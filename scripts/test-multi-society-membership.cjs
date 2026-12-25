// Run only against an isolated PostgreSQL instance via an explicit socket path.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { MultiSocietyMembership1796803000000 } = require('../dist/database/migrations/1796803000000-MultiSocietyMembership');
async function main() {
  const socket = process.argv[2];
  if (!socket || !socket.includes('societyos-multi-test.')) throw new Error('An isolated test socket is required');
  const db = new Client({ host: socket, port: 55438, database: 'postgres', user: require("node:os").userInfo().username, ssl: false, password: undefined });
  await db.connect();
  const u = randomUUID(), role = randomUUID(), role2 = randomUUID(), a = randomUUID(), b = randomUUID();
  try {
    await db.query('CREATE TEMP TABLE user_roles(user_id uuid NOT NULL, role_id uuid NOT NULL, organization_id uuid, PRIMARY KEY(user_id,role_id), UNIQUE(user_id,organization_id))');
    const insert = (r, org) => db.query('INSERT INTO user_roles(user_id,role_id,organization_id) VALUES($1,$2,$3)',[u,r,org]);
    await insert(role,a);
    const migration = new MultiSocietyMembership1796803000000();
    await db.query('BEGIN');
    await migration.up(db);
    await db.query('COMMIT');
    const first = (await db.query('SELECT * FROM user_roles')).rows[0];
    assert.equal(first.user_id,u); assert.equal(first.role_id,role); assert.equal(first.organization_id,a); assert.ok(first.id);
    await insert(role,b);
    await assert.rejects(() => insert(role2,a), error => error.code === '23505');
    await insert(role2,null);
    await assert.rejects(() => insert(role,null), error => error.code === '23505');
    await migration.up(db);
    const rows = (await db.query('SELECT * FROM user_roles')).rows;
    assert.equal(rows.length,3); assert.equal(new Set(rows.map(r=>r.id)).size,3);
    assert.equal(rows.find(r=>r.organization_id===a).id,first.id);
    console.log('PASS: existing row preserved, same role in two societies, different role rejected in same society, one platform membership, idempotent migration');
  } finally { await db.end(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
