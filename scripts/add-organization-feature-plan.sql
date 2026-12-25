-- Additive and idempotent. Apply to the intended database only.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS feature_plan varchar(16) NOT NULL DEFAULT 'COMPLETE';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_feature_plan_check' AND conrelid = 'organizations'::regclass) THEN
    ALTER TABLE organizations ADD CONSTRAINT organizations_feature_plan_check CHECK (feature_plan IN ('COMPLETE','COMMUNITY'));
  END IF;
END $$;
