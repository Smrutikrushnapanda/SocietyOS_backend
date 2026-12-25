// Applies only the explicitly approved additive entitlement migration.
require('dotenv').config({ quiet: true });
const { DataSource } = require('typeorm');
const { getDataSourceOptions } = require('../dist/database/data-source');
const { AddOrganizationFeaturePlan1796802000000 } = require('../dist/database/migrations/1796802000000-AddOrganizationFeaturePlan');
async function main() {
  if (process.argv[2] !== '--apply' || process.env.NODE_ENV !== 'development') throw new Error('Confirm the development database and pass --apply.');
  const db = new DataSource({ ...getDataSourceOptions(), synchronize: false, migrationsRun: false, logging: false });
  await db.initialize();
  const runner = db.createQueryRunner();
  try {
    await runner.connect();
    await runner.startTransaction();
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query("SET LOCAL statement_timeout = '30s'");
    await new AddOrganizationFeaturePlan1796802000000().up(runner);
    const rows = await runner.query("SELECT feature_plan, COUNT(*)::int AS count FROM organizations GROUP BY feature_plan ORDER BY feature_plan");
    await runner.commitTransaction();
    console.log('Feature plan migration verified:', rows);
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally { await runner.release(); await db.destroy(); }
}
main().catch(() => { console.error('Migration failed; verify connectivity and database privileges. No credentials printed.'); process.exitCode = 1; });
