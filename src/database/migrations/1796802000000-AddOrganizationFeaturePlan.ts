import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrganizationFeaturePlan1796802000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS feature_plan varchar(16) NOT NULL DEFAULT 'COMPLETE';
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_feature_plan_check' AND conrelid = 'organizations'::regclass) THEN
          ALTER TABLE organizations ADD CONSTRAINT organizations_feature_plan_check CHECK (feature_plan IN ('COMPLETE','COMMUNITY'));
        END IF;
      END $$;`);
  }
  async down(_queryRunner: QueryRunner): Promise<void> {
    await Promise.resolve();
    throw new Error('Feature plans are organization entitlements; do not drop them without reviewing existing subscriptions.');
  }
}
