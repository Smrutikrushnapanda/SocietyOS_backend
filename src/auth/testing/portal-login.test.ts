import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UnauthorizedException } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { DataSource } from 'typeorm';
import type { Redis } from 'ioredis';
import type { Response } from 'express';
import { AuthService, hashPassword } from '../auth.service';
import { AuthController } from '../controllers/auth.controller';
import type { AuthorizationService } from '../../authorization/authorization.service';
import { User } from '../../database/entities/user.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Resident } from '../../database/entities/resident.entity';
import { StaffMember } from '../../database/entities/staff-member.entity';
import { indiaToday } from '../../organization/service-validity';

const password = 'Portal-login-test-123';
const passwordHash = hashPassword(password);
const portals = ['admin', 'resident', 'guard'];
const roles = ['SOCIETY_ADMIN', 'RESIDENT', 'GUARD', 'SUPER_ADMIN'];

function fixture(role: string) {
  const user = { id: 'portal-user', mobileNumber: '9000000000', passwordHash };
  const state = { role, organizationActive: true, serviceEndDate: null as string | null, profileActive: true, profileExists: true, updates: 0, sessions: 0, rotations: 0, cookies: 0 };
  const values = new Map<string, string>();
  const redis = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => { values.set(key, value); },
    del: async (...keys: string[]) => { keys.forEach(key => values.delete(key)); },
    incr: async (key: string) => { const value = Number(values.get(key) || 0) + 1; values.set(key, String(value)); return value; },
    expire: async () => 1,
    exists: async (key: string) => Number(values.has(key)),
    eval: async (_script: string, _keys: number, sessionKey: string, _otherKey: string, action: string, ttl: number, id: string, userId: string, tokenHash: string) => {
      if (action === 'create') {
        state.sessions++;
        const session = JSON.stringify({ id, userId, tokenHash, expiresAt: Date.now() + ttl * 1000 });
        values.set(sessionKey, session);
        values.set(`refresh:${tokenHash}`, id);
        return session;
      }
      if (action === 'rotate') state.rotations++;
      return values.get(sessionKey) ?? null;
    },
  } as unknown as Redis;
  const source = {
    getRepository: (entity: unknown) => {
      if (entity === User) return {
        findOneBy: async (where: Partial<User>) => (!where.id || where.id === user.id) && (!where.mobileNumber || where.mobileNumber === user.mobileNumber) ? user : null,
        update: async () => { state.updates++; },
      };
      if (entity === Organization) return { findOneBy: async () => state.organizationActive ? { serviceEndDate: state.serviceEndDate } : null };
      if (entity === Resident) return { findOneBy: async () => state.profileExists && state.profileActive ? {} : null };
      if (entity === StaffMember) return { findOneBy: async () => state.profileExists ? { status: state.profileActive ? 'Active' : 'Inactive' } : null };
      throw new Error('Unexpected repository');
    },
  } as unknown as DataSource;
  const authorization = { getUserMemberships: async () => state.role ? [{ role: state.role, organizationId: state.role === 'SUPER_ADMIN' ? null : 'society-a', permissions: [] }] : [] } as unknown as AuthorizationService;
  const jwt = { sign: () => 'access-token' } as unknown as JwtService;
  const service = new AuthService(redis, source, jwt, authorization);
  const controller = new AuthController(service);
  const response = { cookie: () => { state.cookies++; } } as unknown as Response;
  const request = (portal: string) => ({ headers: { 'x-portal-role': portal, 'x-session-mode': 'cookie', origin: 'http://localhost:3000' } });
  return { state, values, service, controller, response, request, user };
}

for (const role of roles) {
  for (const portal of portals) {
    const allowed = portal === 'admin' ? role === 'SOCIETY_ADMIN' : role === portal.toUpperCase();
    for (const method of ['password', 'otp']) {
      test(`${method}: ${role} ${allowed ? 'can' : 'cannot'} sign in to ${portal}`, async () => {
        const f = fixture(role);
        f.values.set(`otp:${f.user.mobileNumber}`, '123456');
        const attempt = () => method === 'password'
          ? f.controller.loginWithPassword({ mobileNumber: f.user.mobileNumber, password }, f.request(portal), f.response)
          : f.controller.verifyOTP({ mobileNumber: f.user.mobileNumber, otp: '123456' }, f.request(portal), f.response);
        if (allowed) {
          const result = await attempt();
          assert.ok('accessToken' in result);
          assert.equal(result.accessToken, 'access-token');
          assert.equal(f.state.sessions, 1);
          assert.equal(f.state.updates, 1);
          assert.equal(f.state.cookies, 1);
          assert.equal('refreshToken' in result, false);
        } else {
          await assert.rejects(attempt, error => error instanceof UnauthorizedException && error.message.includes(`${portal} portal`));
          assert.equal(f.state.sessions, 0);
          assert.equal(f.state.updates, 0);
          assert.equal(f.state.cookies, 0);
        }
      });
    }
  }
}

for (const portal of portals) {
  test(`${portal}: wrong role cannot request an OTP`, async () => {
    const f = fixture(portal === 'resident' ? 'GUARD' : 'RESIDENT');
    await assert.rejects(f.service.requestOTP(f.user.mobileNumber, 'whatsapp', portal, true), UnauthorizedException);
    assert.equal(f.values.has(`otp:${f.user.mobileNumber}`), false);
    assert.equal(f.state.updates, 0);
  });

  test(`${portal}: saved session cannot restore after role changes`, async () => {
    const f = fixture(portal === 'admin' ? 'SOCIETY_ADMIN' : portal.toUpperCase());
    const session = await f.service.loginWithPassword(f.user.mobileNumber, password, portal);
    f.state.role = portal === 'resident' ? 'GUARD' : 'RESIDENT';
    await assert.rejects(f.service.refreshToken(session.refreshToken, 'rotation', portal), UnauthorizedException);
    assert.equal(f.state.rotations, 0);
    assert.equal(f.state.sessions, 1);
  });
}

for (const role of ['RESIDENT', 'GUARD']) {
  for (const failure of ['organizationActive', 'profileActive', 'profileExists'] as const) {
    test(`${role}: ${failure}=false denies login without session or metadata writes`, async () => {
      const f = fixture(role);
      f.state[failure] = false;
      await assert.rejects(f.service.loginWithPassword(f.user.mobileNumber, password, role.toLowerCase()), UnauthorizedException);
      assert.equal(f.state.sessions, 0);
      assert.equal(f.state.updates, 0);
    });
  }
}

test('role removed between OTP request and verification prevents login', async () => {
  const f = fixture('RESIDENT');
  await f.service.requestOTP(f.user.mobileNumber, 'whatsapp', 'resident', true);
  const otp = f.values.get(`otp:${f.user.mobileNumber}`)!;
  f.state.role = '';
  await assert.rejects(f.service.verifyOTP(f.user.mobileNumber, otp, 'resident'), UnauthorizedException);
  assert.equal(f.state.sessions, 0);
  assert.equal(f.state.updates, 0);
});

test('incorrect password stays rejected before portal membership checks', async () => {
  const f = fixture('RESIDENT');
  await assert.rejects(f.service.loginWithPassword(f.user.mobileNumber, 'incorrect', 'admin'), /Invalid mobile number or password/);
  assert.equal(f.state.sessions, 0);
});

for (const role of ['SOCIETY_ADMIN', 'RESIDENT', 'GUARD']) {
  test(`${role}: service expiry denies a new session and an existing session refresh`, async () => {
    const f = fixture(role);
    const portal = role === 'SOCIETY_ADMIN' ? 'admin' : role.toLowerCase();
    f.state.serviceEndDate = indiaToday();
    const session = await f.service.loginWithPassword(f.user.mobileNumber, password, portal);
    assert.ok(session.accessToken);
    // The final valid IST date is inclusive. Earlier dates are expired.
    f.state.serviceEndDate = '2000-01-01';
    await assert.rejects(f.service.loginWithPassword(f.user.mobileNumber, password, portal), /service has expired/);
    await assert.rejects(f.service.refreshToken(session.refreshToken, 'rotation', portal), /service has expired/);
    assert.equal(f.state.sessions, 1);
    assert.equal(f.state.rotations, 0);
  });
}
