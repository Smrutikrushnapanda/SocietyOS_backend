import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AuthSessions } from '../auth-sessions';

const sessionId = 'c7ca6959-6210-40f2-9ce4-c5c04be1fa43';
const refreshToken = `${sessionId}.${'a'.repeat(64)}`;

test('Redis outage is reported as unavailable for both access and refresh validation', async () => {
  const unavailable = async () => { throw new Error('Redis connection closed'); };
  const sessions = new AuthSessions({ get: unavailable, eval: unavailable } as unknown as Redis);

  await assert.rejects(sessions.check(sessionId, 'user-id'), ServiceUnavailableException);
  await assert.rejects(sessions.lookup(refreshToken), ServiceUnavailableException);
});

test('missing records in reachable Redis are still rejected', async () => {
  const missing = async () => null;
  const sessions = new AuthSessions({ get: missing, eval: missing } as unknown as Redis);

  await assert.rejects(sessions.check(sessionId, 'user-id'), UnauthorizedException);
  await assert.rejects(sessions.lookup(refreshToken), UnauthorizedException);
});
