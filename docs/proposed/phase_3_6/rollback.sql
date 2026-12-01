-- Rollback for "phase_3_6". NEVER run without the owner's written approval and a verified backup.
-- It removes only what the migration added. Data written into these columns/tables after the migration is LOST
-- (destination positions, weather alert settings, email timing choices, push subscriptions). Everything that existed before is untouched.
DROP TABLE "push_subscriptions";
ALTER TABLE "user_preferences" DROP CONSTRAINT "user_preferences_email_reminder_lead_check";
ALTER TABLE "user_preferences" DROP CONSTRAINT "user_preferences_weather_alert_lead_check";
ALTER TABLE "user_preferences" DROP CONSTRAINT "user_preferences_weather_rain_threshold_check";
ALTER TABLE "user_preferences" DROP COLUMN "email_reminder_lead_minutes", DROP COLUMN "weather_alert_lead_minutes", DROP COLUMN "weather_rain_threshold", DROP COLUMN "weather_alerts_enabled";
ALTER TABLE "events" DROP CONSTRAINT "events_destination_position_check";
ALTER TABLE "events" DROP COLUMN "destination_longitude", DROP COLUMN "destination_latitude";
-- Also remove the matching lines from backend/prisma/schema.prisma and the migration folder, then run `prisma generate`.
-- (The `_prisma_migrations` history row is only removed by Prisma's own tooling; ask before touching it.)
