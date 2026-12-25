import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JwtService } from '@nestjs/jwt';
import type { DataSource } from 'typeorm';
import type { Redis } from 'ioredis';
import { AuthService } from '../../auth/auth.service';
import { AuthorizationService } from '../../authorization/authorization.service';
import { User } from '../../database/entities/user.entity';
import { UserRole } from '../../database/entities/user-role.entity';
import { Role } from '../../database/entities/role.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Resident } from '../../database/entities/resident.entity';
import { StaffMember } from '../../database/entities/staff-member.entity';
import { VisitorVisit } from '../../database/entities/visitor-visit.entity';
import { VisitorLiveAuthorization } from '../live/visitor-live.authorization';
import { VisitorLiveGateway } from '../live/visitor-live.gateway';
import { VisitorLiveEvents, VISITOR_LIVE_CHANNEL } from '../live/visitor-live.events';
import type { Namespace, Socket } from 'socket.io';
import type { VisitorLiveEvent } from '../live/visitor-live.events';

const userId = '11111111-1111-4111-8111-111111111111';
const orgId = '22222222-2222-4222-8222-222222222222';
const otherOrg = '33333333-3333-4333-8333-333333333333';
const visitId = '44444444-4444-4444-8444-444444444444';
const sid = '55555555-5555-4555-8555-555555555555';
const event: VisitorLiveEvent = { version: 1, eventId: 'test-event', type: 'visit.created', organizationId: orgId, visitId, occurredAt: new Date().toISOString() };

function fixture(signingKey: string) {
  const state = {
    sessionActive: true, role: 'RESIDENT', roleActive: true, permissionActive: true, permission: 'visitor:my',
    membershipOrg: orgId as string | null, organizationActive: true, featurePlan: 'COMPLETE', expired: false,
    profileActive: true, appAccess: true, hostOwned: true, visitExists: true,
  };
  const queries: string[] = [];
  let checks = 0;
  const query = <T>(name: string, result: T): T => { queries.push(name); return result; };
  const redis = {
    eval: async (_script: string, _keyCount: number, sessionKey: string, _unused: string, action: string, _ttl: number, sessionId: string, uid: string) => {
      checks++;
      assert.equal(action, 'check');
      return state.sessionActive && sessionKey === 'auth:session:' + sid && sessionId === sid && uid === userId
        ? JSON.stringify({ id: sid, userId, expiresAt: Date.now() + 60000 }) : null;
    },
  } as unknown as Redis;
  const source = {
    getRepository(entity: unknown) {
      if (entity === User) return { findOneBy: async (where: { id: string }) => query('user', where.id === userId ? { id: userId, mobileNumber: '9000000000' } : null) };
      if (entity === UserRole) return { findBy: async () => query('memberships', [{ roleId: 'role', organization_id: state.membershipOrg }]) };
      if (entity === Role) return { findOneBy: async () => query('role', { name: state.role, isActive: state.roleActive }) };
      if (entity === 'RolePermission') return { query: async () => query('permissions', [{ permission_name: state.permission, permission_is_active: state.permissionActive }]) };
      if (entity === Organization) return { findOneBy: async (where: { id: string }) => query('organization', state.organizationActive && where.id === orgId ? { id: orgId, featurePlan: state.featurePlan, serviceEndDate: state.expired ? '2000-01-01' : null } : null) };
      if (entity === Resident) return { findOneBy: async (where: { id?: string; user_id: string; organization_id: string; app_access_status?: boolean }) =>
        query(where.id ? 'host' : 'profile', state.profileActive && where.user_id === userId && where.organization_id === orgId && (where.id ? state.hostOwned : state.appAccess) ? { id: 'host' } : null) };
      if (entity === StaffMember) return { findOneBy: async () => query('staff', { status: state.profileActive ? 'Active' : 'Inactive' }) };
      if (entity === VisitorVisit) return { findOneBy: async (where: { id: string; organization_id: string }) => query('visit', state.visitExists && where.id === visitId && where.organization_id === orgId ? { host_resident_id: 'host' } : null) };
      throw new Error('Unexpected repository');
    },
  } as unknown as DataSource;
  const jwt = new JwtService();
  const auth = new AuthService(redis, source, jwt, new AuthorizationService(source));
  const live = new VisitorLiveAuthorization(source, jwt, auth);
  const credentials = { accessToken: jwt.sign({ sub: userId, sid }, { secret: signingKey, expiresIn: '5m' }), organizationId: orgId };
  return { state, live, credentials, queries, get checks() { return checks; }, jwt };
}

test('visitor live authorization uses fresh scoped checks without redundant queries', async suite => {
  const signingKey = 'isolated-visitor-auth-test-key-not-for-production';
  const previous = process.env.JWT_ACCESS_TOKEN_SECRET;
  process.env.JWT_ACCESS_TOKEN_SECRET = signingKey;
  suite.after(() => { if (previous === undefined) delete process.env.JWT_ACCESS_TOKEN_SECRET; else process.env.JWT_ACCESS_TOKEN_SECRET = previous; });

  await suite.test('resident sweep does six database reads and delivery does eight with one session check', async () => {
    const f = fixture(signingKey);
    const identity = await f.live.authenticate(f.credentials);
    assert.deepEqual(f.queries, ['user', 'memberships', 'role', 'permissions', 'organization', 'profile']);
    assert.equal(f.checks, 1);
    f.queries.length = 0;
    assert.equal(await f.live.canReceive(identity, event), true);
    assert.deepEqual(f.queries, ['user', 'memberships', 'role', 'permissions', 'organization', 'profile', 'visit', 'host']);
    assert.equal(f.checks, 2);
    assert.equal(await f.live.canReceive(identity, { ...event, organizationId: otherOrg }), false);
    assert.equal(f.checks, 2);
    f.state.hostOwned = false;
    assert.equal(await f.live.canReceive(identity, event), false);
    assert.equal(f.checks, 3);
  });

  await suite.test('guard and society admin require current visitor:read and active staff access', async () => {
    for (const role of ['GUARD', 'SOCIETY_ADMIN']) {
      const f = fixture(signingKey);
      f.state.role = role; f.state.permission = 'visitor:read';
      const identity = await f.live.authenticate(f.credentials);
      f.queries.length = 0;
      assert.equal(await f.live.canReceive(identity, event), true);
      assert.equal(f.queries.length, role === 'GUARD' ? 7 : 6);
      assert.equal(f.queries.includes('host'), false);
      f.state.permissionActive = false;
      await assert.rejects(f.live.canReceive(identity, event), /LIVE_AUTH_DENIED/);
    }
  });

  await suite.test('connected resident loses access immediately after any entitlement or session revocation', async () => {
    for (const revoke of [
      (s: ReturnType<typeof fixture>['state']) => { s.sessionActive = false; },
      (s: ReturnType<typeof fixture>['state']) => { s.membershipOrg = otherOrg; },
      (s: ReturnType<typeof fixture>['state']) => { s.roleActive = false; },
      (s: ReturnType<typeof fixture>['state']) => { s.permissionActive = false; },
      (s: ReturnType<typeof fixture>['state']) => { s.organizationActive = false; },
      (s: ReturnType<typeof fixture>['state']) => { s.featurePlan = 'COMMUNITY'; },
      (s: ReturnType<typeof fixture>['state']) => { s.expired = true; },
      (s: ReturnType<typeof fixture>['state']) => { s.profileActive = false; },
      (s: ReturnType<typeof fixture>['state']) => { s.appAccess = false; },
    ]) {
      const f = fixture(signingKey);
      const identity = await f.live.authenticate(f.credentials);
      revoke(f.state);
      f.queries.length = 0;
      await assert.rejects(f.live.canReceive(identity, event));
      assert.equal(f.queries.includes('visit'), false);
      await assert.rejects(f.live.authenticate(f.credentials));
    }
  });

  await suite.test('platform role, foreign society, bad or expired JWT and missing visit are denied', async () => {
    const f = fixture(signingKey);
    await assert.rejects(f.live.authenticate({ ...f.credentials, organizationId: otherOrg }));
    await assert.rejects(f.live.authenticate({ ...f.credentials, accessToken: 'invalid' }));
    await assert.rejects(f.live.authenticate({ ...f.credentials, accessToken: f.jwt.sign({ sub: userId, sid, exp: Math.floor(Date.now() / 1000) - 1 }, { secret: signingKey }) }));
    const identity = await f.live.authenticate(f.credentials);
    f.state.visitExists = false;
    assert.equal(await f.live.canReceive(identity, event), false);
    f.state.role = 'SUPER_ADMIN'; f.state.membershipOrg = null; f.state.permission = 'visitor:read';
    await assert.rejects(f.live.authenticate(f.credentials));
  });

  await suite.test('gateway delivers with one fresh check and disconnects a revoked socket', async t => {
    const f = fixture(signingKey);
    const events = new VisitorLiveEvents();
    const gateway = new VisitorLiveGateway(f.live, events);
    t.after(() => gateway.onModuleDestroy());
    let middleware!: (socket: Socket, next: (error?: Error) => void) => void;
    gateway.afterInit({ use: (handler: typeof middleware) => { middleware = handler; } } as unknown as Namespace);
    const delivered: unknown[] = [];
    let onDisconnect = () => {};
    const fake = {
      connected: true,
      handshake: { address: '127.0.0.1', auth: f.credentials },
      once: (_type: string, handler: () => void) => { onDisconnect = handler; },
      join: async () => {},
      onAny: () => {},
      emit: (channel: string, payload: unknown) => { if (channel === VISITOR_LIVE_CHANNEL) delivered.push(payload); },
      disconnect: () => { fake.connected = false; onDisconnect(); },
    };
    const socket = fake as unknown as Socket;
    await new Promise<void>((resolve, reject) => middleware(socket, error => error ? reject(error) : resolve()));
    await gateway.handleConnection(socket);
    assert.equal(f.checks, 1);
    events.publish({ id: visitId, organization_id: orgId, updatedAt: new Date() }, 'visit.created');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(delivered.length, 1);
    assert.equal(f.checks, 2, 'delivery should not repeat session revalidation');
    f.state.sessionActive = false;
    events.publish({ id: visitId, organization_id: orgId, updatedAt: new Date() }, 'visit.status_changed');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(delivered.length, 1);
    assert.equal(fake.connected, false);
    assert.equal(f.checks, 3);
  });
});