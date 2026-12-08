-- Add optional per-visit vehicle registration for guest pre-approval and gate check-in.
-- Idempotent; apply before deploying the corresponding application code.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "visitor_visits" ADD COLUMN IF NOT EXISTS "vehicle_plate" varchar(20);
COMMIT;
