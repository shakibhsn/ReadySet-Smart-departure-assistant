-- Rollback for "phase_7". NEVER run without the owner's written approval and a verified backup.
-- Removes only what the migration added; data written after it (place coordinates, per-occurrence ticks, push logs) is LOST.
DROP TABLE "push_delivery_logs";
DROP TABLE "checklist_occurrence_ticks";
ALTER TABLE "saved_places" DROP CONSTRAINT "saved_places_position_check";
ALTER TABLE "saved_places" DROP COLUMN "longitude", DROP COLUMN "latitude";
-- The `_prisma_migrations` history row is only removed by Prisma's own tooling; ask before touching it.
