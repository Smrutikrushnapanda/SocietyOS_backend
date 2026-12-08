ALTER TABLE organizations ADD COLUMN IF NOT EXISTS service_start_date date;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS service_end_date date;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS service_plan varchar(16);
CREATE SEQUENCE IF NOT EXISTS society_identifier_seq;
CREATE UNIQUE INDEX IF NOT EXISTS society_generated_identifier_unique ON organizations(identifier) WHERE identifier ~ '^SOC-[0-9]{4}-[0-9]{5,}$';
CREATE TABLE IF NOT EXISTS organization_onboarding (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  representative_name varchar(150) NOT NULL,
  representative_role varchar(16) NOT NULL CHECK (representative_role IN ('PRESIDENT','SECRETARY')),
  representative_mobile varchar(20) NOT NULL,
  representative_email varchar(255) NOT NULL,
  admin_user_id uuid NOT NULL REFERENCES users(id),
  admin_name varchar(150) NOT NULL,
  identity_name varchar(255) NOT NULL,
  identity_type varchar(100) NOT NULL,
  identity_size integer NOT NULL CHECK (identity_size BETWEEN 1 AND 5242880),
  identity_encrypted bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS organization_service_reminders (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reminder_date date NOT NULL,
  PRIMARY KEY (organization_id,user_id,reminder_date)
);