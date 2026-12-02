# Phases 3 to 6: what was built, how it works, what is not done

> **Update 2026-12-02/03:** the `weather_location` and `phase_3_6` migrations were **applied** (dev, then test) after a verified backup/restore, so the "dormant until the migration" notes below no longer apply: destination positions, weather alert settings, email timing, push subscriptions and the stored weather location now run on PostgreSQL (29 real-database integration tests, `backend/tests/postgresIntegration.test.js`). Still open: see `docs/PRODUCTION_READINESS.md` and `docs/proposed/phase_7/`.

Everything below follows the safety rules: no migration was applied, no database was reset or dropped, no password or role was changed, no secret appears in any file or log. Features that need a database change are written so they stay **dormant and honest** (they say "needs a database update that has not been applied") until you approve `docs/proposed/phase_3_6/`.

## Phase 3: Smart departure recommendation
**The calculation already existed and was verified, not rewritten.** `departureTime = eventStart - arrivalBuffer - travelTime`, `preparationStart = departureTime - preparationTime`, and the expected arrival is `departureTime + travelTime` (the "arrive by" time). Preparation start and departure time are separate numbers in the planner, the timeline, the dashboard and the emails. The planner now says "Expected arrival" and "These are estimates, not guarantees".

**New: travel time from a real routing provider** (`backend/src/services/routing/`, `POST /api/routing/estimate`, `GET /api/routing/status`):
- Providers: `openrouteservice` (key in `ROUTING_API_KEY`, sent in a header, never in a URL or log) or `osrm` (your own server in `ROUTING_URL`; the public demo server is refused in production). Default `none`: no estimate is possible and the reply says `not_configured`.
- The reply is always labelled `estimate: true, trafficIncluded: false`. Neither provider knows live traffic, so no traffic or travel time is ever invented.
- Only two coordinate pairs leave the server (no user id, name or email). 30-minute cache per ~100 m cell, shared in-flight requests, 6-second timeout, rate limit (30 per 10 minutes), login required. Failures come back as `timeout` / `provider_unavailable` / `no_route`, never as a number.
- Event form: "Estimate the travel time (optional)": pick From and To (place search, "use my current location" only after a click), press Estimate, then "Use N min as the travel time". Nothing is written until you press that. Changing the destination clears the old estimate. The live preview recalculates as you edit.
- Missing coordinates or an unconfigured provider: the form says so and you type the time yourself.
- Destination position: the API accepts optional `destinationLatitude` / `destinationLongitude` on events, and the form sends them when you choose "Also use this place as the destination". Until the migration exists the API answers **409** (it never silently drops them). A changed destination text clears the old position.

## Phase 4: Weather alerts
- `weatherAlertRules.js` (pure): looks at the forecast hours between the departure time and the event start. Priority: severe condition, then rain chance at or above your threshold (default 60 %), then wind of 40 km/h or more, then a "feels like" of 38 C or more. The text names the place, the forecast hour and when the forecast was loaded, and says forecasts can change and are not guaranteed.
- A stale forecast, one loaded more than 3 hours ago, a timeout, or no forecast produces **no alert** (never a guess).
- `weatherAlertSweep.service.js`: a second pass of the existing one-minute sweep (no new timers). For each upcoming occurrence whose window is open (from the lead time, default 2 hours, until departure) it asks the existing weather provider for the destination and inserts one notification (type `WEATHER_ALERT`, category `weather`, high priority). The unique dedupe key per occurrence and kind makes duplicates impossible, even with overlapping sweeps or restarts. Skipped occurrences, switched-off notifications, edited destinations and other users are respected. The provider is only called for trips that are inside the window.
- Settings: Settings > Weather alerts (on/off, rain threshold, lead time). While the database update is pending it shows the defaults, explains why they cannot be saved, and the API answers 409.
- **Dormant until the migration:** alerts need a stored destination position. Without one the sweep finds nothing to do and calls no weather provider.

## Phase 5: Recurring events
The README was out of date: daily, weekly on chosen weekdays, monthly (31st clamps to the last day of shorter months), an end date or a number of occurrences, skipping and editing single occurrences, and daylight-saving-safe local times already existed. This phase:
- **Fixed a real bug:** editing a series' clock time or timezone left its skipped / edited occurrences attached to the old times, so a cancelled day silently came back. Exceptions now follow the series (`remapExceptionKey`), in the same transaction.
- Added tests for: cancel + edit, edit one occurrence without touching the series or the others, restore, double cancel (no duplicate), cancelled days still counting toward "number of occurrences", another user's series (404), monthly on the 31st, selected weekdays across a daylight-saving change.
- Not done: see the list at the end (per-occurrence checklist ticks, "this and following").

## Phase 6: Email and push reminders
**Email** (Resend integration, console mode, in-process queue and the one-minute sweep already existed):
- **Fixed:** a reminder email whose attempt failed or was left `PENDING` by a crash was never retried, because its dedupe key stayed taken. A failed one is now retried by a later sweep after a 5-minute cooldown, a stuck one after 10 minutes, at most 9 attempts, claimed atomically (two processes cannot both send). An accepted email is never sent again.
- **New:** reminders are skipped once you told ReadySet you already left, or are preparing / ready (both the in-app and the email sweep; your own taps are the only evidence).
- **New (dormant until the migration):** choose how many minutes before each milestone the email is sent (Settings > Email notifications). The sweep supports it; the API is `GET/PATCH /api/users/me/email-reminder-timing` (the existing email-preferences contract is unchanged).
- Delivery log: every attempt is in `email_logs` (status, attempts, error code; no addresses in logs, no tokens).

**Web Push** (VAPID):
- Backend: `push.service.js` (real `web-push` library; payload encrypted for the device, request signed with your VAPID key, 404/410 drop the subscription), `/api/push/status|subscribe|test`, subscription store, fan-out from the same insert that creates in-app notifications (only genuinely new reminders are pushed, in the background, so a slow push service never delays a sweep; a push failure never removes the in-app notification).
- Security: only real push-service hosts are accepted as endpoints (stops the server being used to call arbitrary addresses), at most 5 devices per user, rate limits, the private key is never returned or logged, only counts are logged.
- Frontend: the service worker has `push` and `notificationclick` handlers (same-origin pages only, same tag replaces instead of duplicating, malformed pushes show a harmless default). Settings > Push notifications asks for permission **only when you press "Turn on"**, and "Turn off" removes the subscription from the server and the browser.
- **Dormant until the migration and your VAPID keys:** the subscription table does not exist yet, and `VAPID_*` are not set. Both states are shown in Settings and answered by the API (503 / 409).
- Scheduling: unchanged and deliberate. There are no stored jobs: one sweep recomputes what is due from the current data every minute, so editing, snoozing, completing or deleting an event is always respected, a restart loses nothing within a 30-minute grace window, and unique dedupe keys prevent duplicates. This works while no browser tab is open, but it assumes **one API process** (the documented model).

## Verification (final run)
| Check | Result |
|---|---|
| Lint | clean |
| Build | passes |
| Frontend tests | 428 passed, 29 files |
| Backend tests | 828 passed, 36 files (2 Windows worker crashes were re-run by the runner; one real failure was found and fixed: a test listing every notification type) |
| Browser: events (create, edit, validation, checklist, planner, delete, phone) | 11 of 11 |
| Browser: travel-time estimates (a local OSRM stand-in plays the provider; configured and not-configured) | 10 of 10 and 4 of 4 |
| Browser: weather alert settings | 8 of 8 |
| Browser: recurring series (skip, then edit the series; the cancelled day stays cancelled) | 6 of 6 |
| Browser: push (settings card, permission untouched on load, the service worker's push handler driven by the browser's own push delivery) | 12 of 12 |
| Browser: PWA / offline | 18 of 18 |
| Browser: Bangladesh map | 29 of 29 (1 note: live nearby places, the public Overpass servers were too slow) |
Screenshots: `docs/screenshots/phase2` to `phase6`.

## Not done, and why
**Needs your approval or something only you can provide**
1. Apply the `phase_3_6` migration (destination positions, weather alert settings, email timing, push subscriptions). Prepared and checked against Prisma's own diff, not applied.
2. Apply the earlier `weather_location` migration (still waiting for the two scratch databases).
3. A routing provider (`ROUTING_PROVIDER` plus a key or your own OSRM). Estimates were verified against a local stand-in, **not** a real provider.
4. VAPID keys. Push was verified up to the push service boundary (real encryption and signing, the service worker, the permission flow), **not** delivered through a real push service to a real device.
5. A Resend key, a verified domain and `EMAIL_REMINDERS_ENABLED=true`. Real email delivery was not verified (mock provider only).
6. `OPENROUTER_API_KEY` for the assistant's model wording (rules mode only was verified).
7. Your decisions: keep past-dated events allowed; checklist ticks per occurrence or per series; whether to keep the scratch databases and `.env.backup-*`.

**Not built**
8. Per-occurrence checklist ticks (needs a table design and your decision).
9. "This and following" editing of a series; a yearly recurrence rule.
10. A persistent job queue: reminders are recomputed every minute by one process (reliable and duplicate-free, but one API process only). Pushes in flight when the server stops are not retried (the in-app notification still exists).
11. A delivery-log **table** for push (counts are logged; email has `email_logs`).
12. Weather alerts by email, and a second alert when a forecast worsens within the same kind.
13. Positions for saved places (only events get a position).
14. A route estimate does not refresh by itself when the destination or time changes (the old estimate is cleared and you press Estimate again); no time-of-day traffic anywhere.
15. A browser test for the Saved places page and for analytics through the UI (covered by API and component tests only).
16. Firefox, Safari and iOS were not tested (only Edge). Live nearby places (Overpass) could not be verified because the public servers were too slow.
17. The migration-dependent code paths (saving a position, saving alert/email settings, storing push subscriptions in PostgreSQL) are tested only through in-memory stand-ins and the "not supported yet" answers; they need a re-run right after the migration.
