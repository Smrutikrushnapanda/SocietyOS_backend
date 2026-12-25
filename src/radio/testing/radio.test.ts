import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenVerifier } from 'livekit-server-sdk';
import type { DataSource } from 'typeorm';
import { Organization } from '../../database/entities/organization.entity';
import { UserRole } from '../../database/entities/user-role.entity';
import { StaffMember } from '../../database/entities/staff-member.entity';
import type { OrganizationContext } from '../../organization/organization-context.service';
import { radioConfig } from '../radio.config';
import { RadioService, radioRoom } from '../radio.service';
import type { AuthService } from '../../auth/auth.service';

const org = '11111111-1111-4111-8111-111111111111';
const user = '22222222-2222-4222-8222-222222222222';
const otherOrg = '33333333-3333-4333-8333-333333333333';
const context: OrganizationContext = {
  userId: user, organizationId: org, organization_id: org,
  isSuperAdmin: false, isCrossOrganization: false, targetOrganizationId: null,
};
const env = {
  NODE_ENV: 'development', LIVEKIT_ENABLED: 'true',
  LIVEKIT_URL: 'ws://127.0.0.1:7880', LIVEKIT_API_KEY: 'test-key',
  LIVEKIT_API_SECRET: 'local-unit-test-not-a-real-credential',
};

function fixture(options: { inactive?: boolean; expired?: boolean; nonGuard?: boolean; revoked?: boolean } = {}) {
  const db = {
    getRepository(entity: unknown) {
      if (entity === Organization) return {
        findOneBy: async (where: { id: string; isActive: boolean }) =>
          where.id === org && where.isActive ? { serviceEndDate: options.expired ? '2000-01-01' : null } : null,
      };
      if (entity === UserRole) return {
        findOne: async ({ where }: any) => !options.nonGuard && where.userId === user
          && where.organization_id === org && where.role.name === 'GUARD' && where.role.isActive ? {} : null,
      };
      if (entity === StaffMember) return {
        findOne: async ({ where }: any) => where.user_id === user && where.organization_id === org
          ? { id: user, name: 'Test Guard', gate: 'Main Gate', status: options.inactive ? 'Inactive' : 'Active' } : null,
      };
      throw new Error('Unexpected repository');
    },
  } as unknown as DataSource;
  return new RadioService(db, {
    validateAccessSession: async () => {
      if (options.revoked) throw new Error('Session revoked');
      return { isPlatform: false };
    },
  } as unknown as AuthService);
}

test('radio configuration is development-only and loopback-only', () => {
  assert.equal(radioConfig(env).apiUrl, 'http://127.0.0.1:7880');
  assert.throws(() => radioConfig({ ...env, NODE_ENV: 'production' }), /not enabled/);
  assert.throws(() => radioConfig({ ...env, LIVEKIT_ENABLED: 'false' }), /not enabled/);
  assert.throws(() => radioConfig({ ...env, LIVEKIT_URL: 'ws://192.168.1.10:7880' }), /loopback/);
  assert.throws(() => radioConfig({ ...env, LIVEKIT_URL: 'ws://localhost:7880/other' }), /loopback/);
});

test('idle reconciliation reduces discovery calls but new admissions, live rooms and failures keep the fast cadence', async t => {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const service = fixture();
  const internals = service as unknown as { reconcileTick(): Promise<void>; media(): unknown };
  let scans = 0, removals = 0;
  let fail = false, orphan = false;
  const media = {
    listRooms: async () => { scans++; if (fail) throw new Error('unavailable'); return orphan ? [{ name: radioRoom(org) }] : []; },
    listParticipants: async () => orphan ? [{ identity: 'old-connection', permission: { canPublish: false } }] : [],
    removeParticipant: async () => { removals++; orphan = false; },
  };
  t.mock.method(internals, 'media', () => media);
  const tick = async (elapsed: number) => { now += elapsed; await internals.reconcileTick(); };
  service.onModuleInit();
  try {
    await tick(2000); await tick(2000);
    assert.equal(scans, 2, 'restart grace keeps two-second scans');
    await tick(120000);
    const idle = scans;
    for (let i = 0; i < 14; i++) await tick(2000);
    assert.equal(scans, idle);
    await tick(2000);
    assert.equal(scans, idle + 1, 'confirmed idle checks every thirty seconds');
    await service.join(context, 'fixture-session');
    await tick(2000); await tick(2000);
    assert.equal(scans, idle + 3, 'new admission immediately bypasses idle cooldown');
    await tick(38000); // absent heartbeat expires admission, but JWT is still valid
    const pendingToken = scans;
    await tick(2000);
    assert.equal(scans, pendingToken + 1, 'outstanding old ticket keeps the fast cadence');
    await tick(120000);
    fail = true;
    await tick(30000);
    const failedAt = scans;
    fail = false;
    orphan = true;
    await tick(2000);
    assert.equal(scans, failedAt + 1, 'failure never establishes an idle cooldown');
    assert.equal(removals, 1, 'an orphan discovered during recovery is removed');
    await tick(2000);
    assert.equal(scans, failedAt + 2, 'observed media rooms keep fast scans until an empty result');
  } finally {
    service.onModuleDestroy();
    t.mock.restoreAll();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('native radio credentials are scoped, replaceable and cannot authorize other connections', async () => {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const options = { revoked: false };
    const service = fixture(options);
    const native = await service.joinNative(context, 'fixture-session');
    assert.match(native.credential, /^[A-Za-z0-9_-]{43}$/);
    const claims = await new TokenVerifier(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET).verify(native.ticket.token);
    assert.equal(claims.video?.room, radioRoom(org));
    assert.equal(claims.video?.canPublish, false);
    await assert.rejects(() => service.nativeControl(native.ticket.token, { action: 'pulse' }), /authorization required/);
    await assert.rejects(() => service.nativeControl(native.credential, { action: 'start', connectionId: otherOrg }), /connection mismatch/);
    const replacement = await service.joinNative(context, 'fixture-session');
    assert.notEqual(native.credential, replacement.credential);
    await assert.rejects(() => service.nativeControl(native.credential, { action: 'pulse' }), /authorization expired/);
    options.revoked = true;
    await assert.rejects(() => service.nativeControl(replacement.credential, { action: 'pulse' }), /session ended/);
    await assert.rejects(() => service.nativeControl(replacement.credential, { action: 'pulse' }), /authorization expired/);
    await assert.rejects(() => fixture({ nonGuard: true }).joinNative(context, 'fixture-session'), /guard access required/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('room keys are isolated by organization', () => {
  assert.notEqual(radioRoom(org), radioRoom(otherOrg));
});

test('expired control connection cannot renew itself or obtain a speaking lease', async (t) => {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const service = fixture();
    const ticket = await service.join(context, 'fixture-session');
    assert.equal(await service.directState(context, 'fixture-session', ticket.connectionId), null);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 36_000);
    await assert.rejects(() => service.directState(context, 'fixture-session', ticket.connectionId), /control connection expired/);
    await assert.rejects(() => service.start(context, 'fixture-session', ticket.connectionId), /control connection expired/);
  } finally {
    t.mock.restoreAll();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('only active guard memberships in the resolved organization receive listen-only admission', async () => {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const ticket = await fixture().join(context, 'fixture-session');
    const claims = await new TokenVerifier(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET).verify(ticket.token);
    // The signed JWT subject is the LiveKit identity; TokenVerifier returns
    // grants separately rather than exposing identity on the returned object.
    assert.equal(JSON.parse(Buffer.from(ticket.token.split('.')[1], 'base64url').toString()).sub, ticket.connectionId);
    assert.equal(claims.video?.room, radioRoom(org));
    assert.equal(claims.video?.roomJoin, true);
    assert.equal(claims.video?.canPublish, false);
    assert.equal(claims.video?.canPublishData, false);
    assert.equal(claims.video?.canSubscribe, true);
    assert.equal(ticket.expiresIn, 120);
    for (const denied of [
      { ...context, organizationId: otherOrg },
      { ...context, organizationId: null },
      { ...context, isSuperAdmin: true },
      { ...context, serviceExpired: true },
    ]) await assert.rejects(() => fixture().join(denied, 'fixture-session'), /guard access required/);
    for (const options of [{ inactive: true }, { expired: true }, { nonGuard: true }]) {
      await assert.rejects(() => fixture(options).join(context, 'fixture-session'), /guard access required/);
    }
    await assert.rejects(() => fixture({ nonGuard: true }).roster(context), /guard access required/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});