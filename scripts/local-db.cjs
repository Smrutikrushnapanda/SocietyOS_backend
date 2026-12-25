// Run with node scripts/local-db.cjs start|status|stop|import-neon.
// This Mac's private cluster, URLs and archives stay outside Git.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const dotenv = require('dotenv');

process.umask(0o077);
process.chdir(path.resolve(__dirname, '..'));
const dir = path.resolve('.local/societyms-postgres');
const data = path.join(dir, 'data');
const bin = '/opt/homebrew/opt/postgresql@18/bin';
const devFile = path.join(dir, 'development.env');
const readUrl = file => dotenv.parse(fs.readFileSync(file)).DATABASE_URL;
const action = process.argv[2];
if (require.main === module && action === 'ensure') {
  // Only start this private Mac cluster for a backend configured to use it.
  if (!fs.existsSync(devFile) || process.env.NODE_ENV === 'production') process.exit(0);
  const configured = process.env.DATABASE_URL || (fs.existsSync('.env') && readUrl('.env'));
  if (!configured || ![readUrl(devFile), readUrl('.env.societyms-local')].includes(configured)) process.exit(0);
}
function localDatabase(file, database, user) {
  const u = new URL(readUrl(file));
  if (u.host !== '127.0.0.1:55433' || u.pathname !== '/' + database ||
      u.username !== user || u.search !== '?sslmode=disable') {
    throw Error('Unexpected local database URL');
  }
  return u;
}

function command(name, args, extra = {}, allowed = [0]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')));
  const result = spawnSync(path.join(bin, name), args, {
    env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!allowed.includes(result.status)) {
    const log = path.join(dir, name + '-' + Date.now() + '.log');
    fs.writeFileSync(log, result.stderr || String(result.error), { flag: 'wx' });
    throw Error(name + ' failed. Private log at ' + log);
  }
  return result.status;
}

function running() {
  return command('pg_ctl', ['-D', data, 'status'], {}, [0, 3]) === 0;
}

function connection(u) {
  const remote = u.hostname.endsWith('.neon.tech');
  if (!remote && u.hostname !== '127.0.0.1') throw Error('Unknown database host');
  return {
    host: u.hostname.replace('-pooler.', '.'), port: Number(u.port || 5432),
    user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.slice(1)), connectionTimeoutMillis: 15000,
    ssl: remote ? { rejectUnauthorized: true } : false,
    options: remote ? '-c default_transaction_read_only=on' : '',
  };
}

function pgEnv(u) {
  const config = connection(u);
  return {
    PGHOST: config.host, PGPORT: String(config.port), PGUSER: config.user,
    PGPASSWORD: config.password, PGDATABASE: config.database, PGCONNECT_TIMEOUT: '15',
    PGSSLMODE: config.ssl ? 'verify-full' : 'disable',
    ...(config.ssl ? { PGSSLROOTCERT: 'system', PGOPTIONS: config.options } : {}),
  };
}

async function inventory(client) {
  const { rows } = await client.query(`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname !~ '^pg_'
      AND n.nspname <> 'information_schema' AND NOT c.relispartition
    ORDER BY 1`);
  const tables = rows.map(r => r.name).sort();
  if (!tables.length) return [];
  const counts = await client.query(tables.map((name, i) =>
    'SELECT ' + i + ' AS pos, count(*)::text AS n FROM ' + name).join(' UNION ALL ') + ' ORDER BY pos');
  return tables.map((name, i) => [name, counts.rows[i].n]);
}

async function transfer(sourceUrl, targetUrl) {
  const source = new Client(connection(sourceUrl));
  const target = new Client(connection(targetUrl));
  const archive = path.join(dir, 'societyms-' + Date.now() + '.dump');
  try {
    await target.connect();
    if ((await inventory(target)).length) throw Error('Local tables exist. Refusing to overwrite them.');
    await source.connect();
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = (await source.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    const before = await inventory(source);
    for (const name of ['public.users', 'public.organizations', 'public.user_roles']) {
      if (!before.some(([table]) => table === name)) throw Error('Source lacks ' + name);
    }
    command('pg_dump', ['-w', '-Fc', '--no-acl', '--no-owner', '--snapshot', snapshot,
      '--file', archive + '.partial'], pgEnv(sourceUrl));
    fs.renameSync(archive + '.partial', archive);
    await source.query('COMMIT');
    console.log('Export saved in ' + archive);
    command('pg_restore', ['-w', '--single-transaction', '--no-owner', '--no-acl',
      '--exit-on-error', '--dbname', connection(targetUrl).database, archive], pgEnv(targetUrl));
    const after = await inventory(target);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw Error('Table counts differ. Backend unchanged.');
    console.log('Verified', after.length, 'tables and', after.reduce((n, [, count]) => n + Number(count), 0), 'rows.');
  } finally {
    await Promise.allSettled([source.end(), target.end()]);
  }
}

async function main(action) {
  if (action === 'stop') {
    if (running()) command('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    return console.log('SocietyMS PostgreSQL stopped.');
  }
  if (!['ensure', 'start', 'status', 'import-neon'].includes(action)) throw Error('Use start, status, stop or import-neon');
  if (!running()) {
    if (action === 'status') return console.log('SocietyMS PostgreSQL stopped.');
    command('pg_ctl', ['-D', data, '-l', path.join(dir, 'server.log'), '-w', 'start']);
  }
  const activeUrl = process.env.DATABASE_URL || readUrl('.env');
  const dev = localDatabase(devFile, 'societyms_dev', 'societyms_dev');
  const archive = localDatabase('.env.societyms-local', 'societyms', 'societyms_app');
  for (const db of [dev, archive]) {
    if (action === 'ensure' && db.href !== activeUrl) continue;
    const client = new Client(connection(db));
    try {
      await client.connect();
      const { rows: [row] } = await client.query('SELECT current_database() AS db, count(*) AS tables FROM pg_stat_user_tables');
      console.log(row.db, 'at 127.0.0.1:55433, tables:', row.tables, db.href === activeUrl ? '(backend)' : '');
    } finally {
      await client.end();
    }
  }
  if (action !== 'import-neon') return;
  if (activeUrl === archive.href) throw Error('Refusing to import into the active backend database.');
  const source = new URL(readUrl(path.join(dir, 'neon-source.env')));
  if (!source.hostname.endsWith('.neon.tech')) throw Error('Expected a saved Neon URL.');
  await transfer(source, archive);
  console.log('Restored into societyms. Your development database and .env are unchanged.');
}

if (require.main === module) {
  main(process.argv[2]).catch(err => {
    if (err.code === '53000' || /exceeded the quota/i.test(err.message)) {
      console.error('Neon quota exhausted. No export possible until access returns.');
    } else {
      console.error(err.code || err.message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[URL]'));
    }
    process.exitCode = 1;
  });
}
module.exports = { transfer };
