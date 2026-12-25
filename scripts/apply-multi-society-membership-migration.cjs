// Only run against the explicitly approved development database.
require('dotenv').config({ quiet: true });
const { DataSource } = require('typeorm');
const { getDataSourceOptions } = require('../dist/database/data-source');
const { MultiSocietyMembership1796803000000 } = require('../dist/database/migrations/1796803000000-MultiSocietyMembership');
async function main() {
  if (process.argv[2] !== '--apply' || process.env.NODE_ENV !== 'development') throw new Error('Development environment and --apply are required.');
  const db = new DataSource({ ...getDataSourceOptions(), synchronize: false, migrationsRun: false, logging: false });
  await db.initialize();
  const runner = db.createQueryRunner();
  try {
    await runner.connect();
    await runner.startTransaction();
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query("SET LOCAL statement_timeout = '30s'");
    await runner.query('LOCK TABLE user_roles IN ACCESS EXCLUSIVE MODE');
    const [{count: before}] = await runner.query('SELECT count(*)::int AS count FROM user_roles');
    await new MultiSocietyMembership1796803000000().up(runner);
    const [{count: after, ids}] = await runner.query('SELECT count(*)::int AS count, count(DISTINCT id)::int AS ids FROM user_roles');
    if (before !== after || after !== ids) throw new Error('Membership verification failed');
    const [pk] = await runner.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='user_roles'::regclass AND contype='p'");
    if (pk.definition !== 'PRIMARY KEY (id)') throw new Error('Primary key verification failed');
    await runner.commitTransaction();
    console.log('Multi-society migration verified:', { before, after, uniqueMembershipIds: ids, primaryKey: pk.definition });
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally { await runner.release(); await db.destroy(); }
}
main().catch(error => { console.error('Migration failed safely:', error.code || error.name); process.exitCode = 1; });
