import { createHash, timingSafeEqual } from 'node:crypto';

/** Reserved internal login identity, never a resident/guard phone account. */
export const PLATFORM_ACCOUNT = 'platform:super-admin';

export function readPlatformCredentials(env: NodeJS.ProcessEnv = process.env) {
  const username = (env.super_admin_username ?? env.SUPER_ADMIN_USERNAME ?? '').trim();
  const password = env.super_admin_password ?? env.SUPER_ADMIN_PASSWORD ?? '';
  if (!username || !password) return null;
  // Accept local development credentials but refuse weak production defaults.
  if (env.NODE_ENV === 'production' && (password.length < 12 || /^(password|admin|changeme|123456)/i.test(password))) return null;
  return { username, password };
}

export function constantTimeCredentialMatch(received: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(received), digest(expected));
}
