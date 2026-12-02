# Proposed migration `phase_3_6` (prepared, NOT applied)

Status: **APPLIED on 2026-12-02** to `readyset_isolated_dev` and then `readyset_isolated_test` (after a verified backup and restore into new scratch databases), together with `weather_location`, as migrations `20261126000000_weather_location` and `20261127000000_phase_3_6`. The text below is the original proposal and is kept for the record; the folder files were copied byte-for-byte into `backend/prisma/migrations/`.

## What it adds (additive only)
| Change | Used by | Existing data |
|---|---|---|
| `events.destination_latitude`, `destination_longitude` (nullable `DOUBLE PRECISION`, both set or both NULL, range-checked) | storing the map position of a destination; weather alerts use it | all existing events get NULL (no position), exactly as today |
| `user_preferences.weather_alerts_enabled` (default true), `weather_rain_threshold` (60), `weather_alert_lead_minutes` (120), `email_reminder_lead_minutes` (0) | the weather alert settings and the email reminder timing choice | every existing user gets the defaults; behaviour is unchanged (0 = email at the milestone, as now) |
| new table `push_subscriptions` (unique `endpoint`, FK to `users` with `ON DELETE CASCADE`) | Web Push | new, empty |

Nothing is dropped, renamed, rewritten or backfilled. `ADD COLUMN ... DEFAULT <constant>` is a metadata-only change on PostgreSQL 11 and later (this server runs 17), so no table is rewritten; the locks are brief.

Prisma was asked to compare the current schema with the proposed one **without connecting to a database** (`prisma migrate diff --from-schema-datamodel ... --to-schema-datamodel ... --script`). Its SQL is identical to `migration.sql` apart from the `CHECK` constraints, which I added by hand (Prisma does not model them, and ignores them when comparing).

## What switches on when it is applied (no further code change)
The code is already written to detect these columns/tables (`supportsField` / `supportsModel`) and does nothing, or answers 409 "needs a database update", until the regenerated Prisma client knows them:
- The event form's "Also use this place as the destination" saves the position; weather alerts start being created for events that have one.
- Settings → Weather alerts becomes editable; Settings → Push notifications can subscribe (it also needs the VAPID keys in `backend/.env`, see below).
- The email reminder timing choice is read (an API/UI to choose it is **not built yet**; the column and the sweep support are).

The paths that run after the migration (saving a position, saving settings, storing subscriptions) are exercised by tests only through in-memory stand-ins and by the "not supported yet" answers; **they cannot be tested against PostgreSQL until the migration exists**. Plan on running the test suite and the browser checks again right after applying it.

## Rollback
`rollback.sql` removes exactly what was added. It loses only data written after the migration (positions, settings, subscriptions). Run it only with your approval and a verified backup.

## Procedure (when you approve)
1. Backup and restore verification first (the same procedure as before: `pg_dump` custom format of the dev and test databases, restore into the two scratch databases, compare tables, columns, constraints, indexes, row counts). The scratch databases `readyset_scratch_restore_dev_20261126` and `readyset_scratch_restore_test_20261126` must exist and be empty (owner `readyset_isolated_app`); they do not exist yet. The `weather_location` migration is waiting for the same databases, so the two can share one backup and one approval if you prefer (or be applied in sequence).
2. Create `backend/prisma/migrations/<timestamp>_phase_3_6/migration.sql` from this folder's file; apply the `schema.diff` lines to `schema.prisma`.
3. `npm --prefix backend run db:deploy` (development), then `db:migrate:test` (test), then `db:generate`.
4. Verify: columns and defaults (`information_schema`), constraints, the old data fingerprint unchanged, then backend tests, frontend tests, lint, build and the browser checks.

## Things only you can provide (not code)
- **Web Push:** generate the keys once with `npx web-push generate-vapid-keys` and put `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (`mailto:you@example.com`) in `backend/.env`. The private key stays in that file only; I never print it. Push needs HTTPS (or localhost).
- **Email:** `EMAIL_MODE=provider`, `RESEND_API_KEY`, `EMAIL_FROM` and a verified sending domain (see the README email section), and `EMAIL_REMINDERS_ENABLED=true`.
- **Travel-time estimates:** `ROUTING_PROVIDER` (`openrouteservice` with `ROUTING_API_KEY`, or your own `osrm` server with `ROUTING_URL`).
