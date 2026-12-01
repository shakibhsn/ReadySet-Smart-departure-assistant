-- Proposed migration "phase_3_6": NOT APPLIED. Additive only: nothing is dropped, renamed, rewritten or backfilled.
-- Existing rows keep working: new event columns are NULL, new preference columns take their documented defaults.

-- AlterTable: the map position of an event's destination (weather alerts, future routing). Both set or both NULL.
ALTER TABLE "events" ADD COLUMN     "destination_latitude" DOUBLE PRECISION,
ADD COLUMN     "destination_longitude" DOUBLE PRECISION;

ALTER TABLE "events" ADD CONSTRAINT "events_destination_position_check" CHECK (
    ("destination_latitude" IS NULL) = ("destination_longitude" IS NULL)
    AND ("destination_latitude" IS NULL OR "destination_latitude" BETWEEN -90 AND 90)
    AND ("destination_longitude" IS NULL OR "destination_longitude" BETWEEN -180 AND 180)
);

-- AlterTable: weather alert settings and the email reminder timing choice (constant defaults: no table rewrite on PostgreSQL 11+).
ALTER TABLE "user_preferences" ADD COLUMN     "weather_alerts_enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "weather_rain_threshold" INTEGER NOT NULL DEFAULT 60,
ADD COLUMN     "weather_alert_lead_minutes" INTEGER NOT NULL DEFAULT 120,
ADD COLUMN     "email_reminder_lead_minutes" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_weather_rain_threshold_check" CHECK ("weather_rain_threshold" BETWEEN 1 AND 100);
ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_weather_alert_lead_check" CHECK ("weather_alert_lead_minutes" IN (30, 60, 120, 180));
ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_email_reminder_lead_check" CHECK ("email_reminder_lead_minutes" IN (0, 5, 10, 15, 30, 60));

-- CreateTable: one row per browser the user turned push notifications on for.
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "endpoint" VARCHAR(1000) NOT NULL,
    "p256dh" VARCHAR(200) NOT NULL,
    "auth" VARCHAR(60) NOT NULL,
    "user_agent" VARCHAR(200),
    "failure_count" INTEGER NOT NULL DEFAULT 0,
    "last_success_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions"("user_id");

-- AddForeignKey (deleting a user deletes their subscriptions: no orphans)
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
