-- Add persistent guest vehicle occupancy to existing common parking bays.
-- Idempotent; apply before deploying the corresponding application code.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "parking_slots" ADD COLUMN IF NOT EXISTS "visitor_vehicle_plate" varchar(20);
CREATE UNIQUE INDEX IF NOT EXISTS "parking_visitor_plate_org_unique"
  ON "parking_slots" ("organization_id", "visitor_vehicle_plate")
  WHERE "visitor_vehicle_plate" IS NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'parking_visitor_occupancy_check'
                 AND conrelid = 'parking_slots'::regclass) THEN
    ALTER TABLE "parking_slots" ADD CONSTRAINT "parking_visitor_occupancy_check"
      CHECK ("visitor_vehicle_plate" IS NULL OR
             ("status" = 'OCCUPIED' AND "flat_id" IS NULL AND
              "resident_id" IS NULL AND "vehicle_id" IS NULL));
  END IF;
END $$;
COMMIT;