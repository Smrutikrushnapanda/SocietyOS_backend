// Run only after confirming the configured development database is the intended target.
// Applies exactly one additive migration, never historical migrations or schema sync.
require('dotenv').config({ quiet: true });
const { DataSource } = require('typeorm');
const { getDataSourceOptions } = require('../dist/database/data-source');
const { AddRadioTransmissionHistory1796801000000 } =
  require('../dist/database/migrations/1796801000000-AddRadioTransmissionHistory');

async function main() {
  if (process.argv[2] !== '--apply' || process.env.NODE_ENV !== 'development') {
    throw new Error('Use --apply only with the intended development database and NODE_ENV=development.');
  }
  const db = new DataSource({ ...getDataSourceOptions(), synchronize: false, migrationsRun: false, logging: false });
  await db.initialize();
  const runner = db.createQueryRunner();
  try {
    await runner.connect();
    await runner.startTransaction();
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query("SET LOCAL statement_timeout = '30s'");
    await new AddRadioTransmissionHistory1796801000000().up(runner);
    const [row] = await runner.query("SELECT to_regclass('radio_transmissions') IS NOT NULL AS ready");
    if (!row.ready) throw new Error('Radio history table not found after migration');
    await runner.commitTransaction();
    console.log('Radio transmission history migration applied and verified.');
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
    await db.destroy();
  }
}
main().catch(() => {
  console.error('Radio history migration failed. No credentials printed. Check database permissions and connectivity.');
  process.exitCode = 1;
});