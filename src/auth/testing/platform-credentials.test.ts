import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constantTimeCredentialMatch, readPlatformCredentials, PLATFORM_ACCOUNT } from '../platform-credentials';

test('platform credentials are server configuration only and fail closed when absent', () => {
  assert.equal(readPlatformCredentials({}), null);
  assert.equal(readPlatformCredentials({ super_admin_username: 'operator' }), null);
  assert.deepEqual(readPlatformCredentials({ super_admin_username: 'operator', super_admin_password: 'local-test' }), { username: 'operator', password: 'local-test' });
  assert.equal(readPlatformCredentials({ NODE_ENV: 'production', super_admin_username: 'operator', super_admin_password: 'password' }), null);
  assert.ok(PLATFORM_ACCOUNT.includes(':'));
});
test('credential comparison validates exact values without length exceptions', () => {
  assert.equal(constantTimeCredentialMatch('operator', 'operator'), true);
  assert.equal(constantTimeCredentialMatch('wrong', 'operator'), false);
  assert.equal(constantTimeCredentialMatch('operator ', 'operator'), false);
  assert.equal(constantTimeCredentialMatch('', 'operator'), false);
});
