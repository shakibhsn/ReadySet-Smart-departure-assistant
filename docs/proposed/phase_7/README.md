# Proposed migration `phase_7` (prepared, NOT applied)

Status: **needs your separate written approval.** Nothing here has been run against any database. The files are not in `backend/prisma/migrations/` and `schema.prisma` is unchanged.

## What it adds (additive only)
| Change | Enables | Existing data |
|---|---|---|
| `saved_places.latitude`, `longitude` (nullable, both-or-neither, range CHECK) | map positions for saved places (weather alerts and route estimates for places you saved by name) | every existing place gets NULL, as today |
| new table `checklist_occurrence_ticks` (unique `(item_id, occurrence_start)`, FK to `checklist_items` and `users`, `ON DELETE CASCADE`) | **per-occurrence checklist completion** for repeating events (your decision: ticks are per occurrence) | new, empty; existing ticks on a series' items keep working as the series-level state |
| new table `push_delivery_logs` (status `sent|gone|failed`, optional HTTP status; no endpoint, key or message text) | push delivery history and diagnostics | new, empty |

`migration.sql` = Prisma's own diff (`prisma migrate diff`, no database connection) + two hand-written CHECK constraints. `rollback.sql` removes exactly what was added. `schema.diff` lists the Prisma lines to add. No `DROP`, `TRUNCATE`, `DELETE`, `UPDATE`, rename, type change or backfill in the forward SQL (the words `ON DELETE/UPDATE CASCADE` are foreign-key actions on the new tables).

## Code that is NOT written yet (and why)
These three features need the tables to exist before the code can be tested against real data, and the per-occurrence checklist changes behaviour users already rely on (offline ticks, sync, templates, analytics):
1. **Per-occurrence ticks:** `GET/PATCH` checklist routes take an optional `occurrenceStart`; a tick on one occurrence never changes another; analytics and "unchecked items" use the occurrence's own ticks; the offline queue and sync conflict rules must carry `occurrenceStart`.
2. **Saved-place coordinates:** the place form gets "pin this place on the map" (same place search as the event form); the weather alert sweep and the route helper use them.
3. **Push delivery log:** `insert.js`/`push.service.js` write one row per attempt; Settings shows the last result per device; a retention job removes rows older than 30 days (a bounded delete of the new table only).

After approval the order is: backup + restore verification into scratch databases, add the migration folder and schema lines, guarded `db:deploy` (dev, verify, then test), `db:generate` (stop the API first), then write and test the three features above.
