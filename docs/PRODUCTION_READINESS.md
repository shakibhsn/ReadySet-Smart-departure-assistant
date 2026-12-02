# Production readiness: security review, deployment checklist, reminder queue, integrations

Nothing here deploys anything. No AWS resource was created and nothing was published. Status as of the last verification run (see `docs/TESTING.md` for exact counts).

## 1. Security review (hands-on, not only `npm audit`)

Method: read the Express wiring, authentication, error handling, every Prisma query that is keyed by an id, every external call, the assistant and the push code; wrote regression tests (`backend/tests/securityHardening.test.js`, 53 tests; `backend/tests/postgresIntegration.test.js`, 29 tests) and ran them against the real PostgreSQL test database.

### Found and fixed in this pass
| # | Finding | Risk | Fix |
|---|---|---|---|
| 1 | CORS allowed `GET POST PATCH DELETE OPTIONS` but not `PUT`; the new `PUT /users/me/weather-location` would have failed its browser preflight when the frontend and API are on different origins | functional (would have shipped broken) | `PUT` added; test checks every method's preflight |
| 2 | No `trust proxy` setting: behind a load balancer every user shares the proxy's IP, so per-IP rate limits (login brute-force protection) either block everyone or can be dodged through `X-Forwarded-For` | medium in production | new `TRUST_PROXY` (number of proxies, default 0, max 5); tests prove header spoofing does not reset a limit |
| 3 | Only some routes had rate limits | low | generous global per-IP backstop on `/api` (3000 / 15 min; off only in the test environment); health checks excluded |
| 4 | `server.close()` could wait forever on open connections during shutdown | low (stuck deploys) | 10-second forced exit |
| 5 | Unhandled promise rejections were not logged | low (silent failure) | logged by name/code only (never the message, which can hold user input) |
| 6 | No readiness probe (liveness only) | low | `GET /api/health/ready` checks the database, answers 503 without detail |

### Verified as already sound (with tests)
- **JWT:** HS256 pinned (an HS384 token with the right secret, an `alg: none` token, a wrong-secret token, a tampered payload and an expired token are all 401); `tv` (token version) makes logout revoke old tokens; the user id comes only from the signed token, never from body or URL; a body that tries to set `userId` is refused.
- **Passwords:** bcrypt (rounds from config); login does the hash comparison against a dummy hash for unknown emails and returns the same answer for unknown email and wrong password (no user enumeration).
- **Authorization / IDOR / BOLA:** every by-id query in `services/` is scoped by `userId` (reviewed by search: no `where: { id }` on user-owned data); ownership tests exist for events, checklist items, templates, saved places, notifications, push subscriptions, weather location, destination positions.
- **Input validation / mass assignment:** strict zod schemas (unknown fields are rejected), body limit 10 kB (413), malformed JSON 400 without detail.
- **SQL injection:** no raw SQL anywhere in `src/` (Prisma only); injection strings are stored as text; the migration CHECK constraints are a second line of defence behind the API validation.
- **Headers / CORS / errors:** helmet (HSTS, nosniff, frame, CSP); one allowed origin, no credentials, never reflected or `*`; 404/500 answers carry no stack or internals; database errors are logged by name and code only.
- **SSRF:** push endpoints must be on a short allowlist of real push services; the routing provider URL is operator configuration (the public OSRM demo is refused in production); weather and place search call fixed provider hosts with only coordinates/queries.
- **AI assistant / prompt injection:** the model only words an answer that rules already computed; its output is validated against the facts; it cannot call tools or change data. A change needs a signed confirmation bound to the user, the action, the event and the old value, valid for 10 minutes, re-checked on the server (changed event: 409).
- **Secrets:** no key is printed, logged or returned (`/push/status` returns only the public key; routing key goes in a header; logs carry names and counts). `.env` files are git-ignored.
- **Notification and push endpoints:** all need a login; another user's id or endpoint can never read or remove your device or notification.

### Accepted or open (not fixed, with reasons)
| Item | Why it is open |
|---|---|
| Bearer token in `sessionStorage`/`localStorage` (not an HttpOnly cookie) | A deliberate, documented trade-off (README section 5): an XSS bug would expose it. Mitigations: short token lifetime, no `dangerouslySetInnerHTML`, helmet CSP on the API. Moving to HttpOnly cookies needs CSRF protection and is a larger change. |
| The frontend host's own security headers (CSP, HSTS) | Set by whoever serves the static files (see the checklist below), not by this repository. |
| Push subscription ownership moves if the same endpoint is subscribed from another account | Intended (one device, one owner at a time after a re-login). Exploiting it needs the victim's secret endpoint and keys. |
| The assistant's confirmation token is signed with `JWT_SECRET` | Different format from a JWT, so no confusion; a separate `ASSISTANT_SECRET` would be cleaner. Low priority. |
| Confirmation tokens can be replayed inside their 10 minutes | Harmless by design: the second use finds the value already applied and does nothing. |
| No automated dependency/secret scanning in CI | There is no CI pipeline in the repository yet. |
| Not a penetration test | No fuzzing, no external scan, no review of the hosting environment. The application is **not** claimed to be "fully secure". |

## 2. Deployment readiness (AWS or any host)

**Prepared in code:** `npm --prefix backend start` (plain `node src/server.js`), `npm run build` (static `dist/`), liveness `GET /api/health`, readiness `GET /api/health/ready`, graceful shutdown, `TRUST_PROXY`, production refusals at start (see below).

The API refuses to start in production if: `JWT_SECRET` is shorter than 32 characters, `EMAIL_MODE` is not `provider`, the public OSRM demo is configured, only part of the VAPID settings are set, or a shadow database URL is present.

Checklist (do these on the host; none was done):
- [ ] **Database:** managed PostgreSQL 17 (for example RDS), TLS on, private subnet, automated backups. Put the URL in the platform's secret store, never in git. Apply migrations from a trusted machine with the standard `prisma migrate deploy` after a backup; the repository's `db:deploy` wrapper deliberately accepts **only the local isolated databases**, so it will refuse a hosted URL (by design).
- [ ] **HTTPS everywhere** (load balancer or CDN terminates TLS); `FRONTEND_URL` and `APP_BASE_URL` are `https://` origins. Web Push and the service worker require HTTPS.
- [ ] **`NODE_ENV=production`**, a random `JWT_SECRET` (`openssl rand -base64 48`), `TRUST_PROXY=1` behind one load balancer (set it to the real number of proxies, never more).
- [ ] **One API process** is the supported model for the reminder sweep (see section 3); running two is safe against duplicates but doubles provider calls.
- [ ] **Static frontend** served with: `index.html` for every route (SPA fallback), `/sw.js` with `Cache-Control: no-cache`, hashed assets cacheable for a year, and headers `Strict-Transport-Security`, `Content-Security-Policy` (default-src 'self'; connect-src the API origin and the map/geocoding hosts; img-src 'self' data: https://*.tile.openstreetmap.org), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
- [ ] **Health checks:** load balancer target group on `/api/health/ready`.
- [ ] **Logging and monitoring:** stdout JSON lines go to the platform's log service (CloudWatch). Add alarms on 5xx rate, `Unhandled error`, `Unhandled promise rejection`, and `email.` / `push.` failure counts. Error monitoring (Sentry or similar) is not wired in.
- [ ] **Own map/place services:** the public Overpass and OpenStreetMap tile servers are for light use; use your own Overpass and a permitted tile provider for real traffic.
- [ ] **Backups and restore drills** before every migration (as done for this project).

## 3. Persistent reminder queue: evaluation

Today a one-minute sweep recomputes what is due from the current data. Notifications, email logs and weather alerts each carry a unique dedupe key; email attempts are claimed atomically; pushes are sent only for rows the sweep actually inserted.

- **Safe with more than one API process?** Duplicates are prevented by the database (unique keys, atomic claims), so a second instance cannot double-send. It would only repeat the weather forecast calls. (The earlier "one process only" note was more cautious than necessary.)
- **What a queue would add:** retry of pushes in flight when the process dies; per-job back-off; less repeated provider work with several instances.
- **What it would cost:** a new table or a broker (Redis/SQS), a worker process, and a second source of truth that must stay consistent when events are edited, snoozed or deleted (today they simply take effect on the next sweep).
- **Recommendation:** do **not** build a queue now. Keep the sweep; if traffic grows, first add a PostgreSQL advisory lock around the sweep so only one instance does the work at a time (no new table), and keep the push delivery log (migration `phase_7`) so failures become visible. Revisit a real queue only when the sweep itself becomes slow.

## 4. Integrations: what was verified, and how

| Integration | State on this machine | What was tested | Not verified |
|---|---|---|---|
| OpenRouteService | no key set (`ROUTING_PROVIDER` absent) | safe "not configured" state (API and browser); full flow against a local stand-in server (`e2e/fake-osrm.mjs`, fixed answer); timeouts, no-route, rate limit, cache, labels (estimate, no traffic) | any real provider answer, accuracy, quota behaviour |
| VAPID Web Push | no keys | real `web-push` encryption and signing, service worker `push` handler driven by the browser, subscription storage in PostgreSQL, 410 cleanup, ownership | delivery through FCM/Mozilla/Apple to a real device |
| Resend email | key and sender empty, `EMAIL_MODE=console` | console provider, retries, dedupe, reminder suppression | any real send, domain verification |
| OpenRouter AI | no key | rules-only mode with a clear unavailable state | any model answer |

`backend/.env` currently has `EMAIL_REMINDERS_ENABLED=true` with `EMAIL_MODE=console` and no Resend key. In console mode nothing leaves the machine (messages are only printed), so no real email can be sent, but you asked for reminders to stay disabled until the configuration is verified: set it to `false` in `backend/.env` (this file was not edited).

**To verify a real push delivery** after you put the VAPID keys in `backend/.env` (`npx web-push generate-vapid-keys`, `VAPID_SUBJECT=mailto:you@example.com`): restart the API, open Settings, press "Turn on push notifications", allow the permission, press "Send a test". The result (delivered or not) is shown on that card. Test it on `http://localhost` or HTTPS only.
