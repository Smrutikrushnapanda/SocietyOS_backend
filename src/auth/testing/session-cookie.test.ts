import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Response } from 'express';
import type { AuthService } from '../auth.service';
import { AuthController } from '../controllers/auth.controller';
import { inactivitySecondsFor } from '../auth-sessions';

for (const portal of ['guard', 'resident']) {
  test(`${portal}: late activity cannot overwrite rotated refresh cookie`, async () => {
    const cookieName = `societyos_refresh_${portal}`;
    const expiresAt = Date.now() + inactivitySecondsFor(portal) * 1000;
    const cookies = new Map([[cookieName, 'original-token']]);
    const cookieWrites: { token: string; options: Record<string, unknown> }[] = [];
    const response = {
      cookie: (name: string, token: string, options: Record<string, unknown>) => {
        cookies.set(name, token);
        cookieWrites.push({ token, options });
      },
    } as unknown as Response;
    const request = () => ({
      headers: {
        'x-session-mode': 'cookie', 'x-portal-role': portal.toUpperCase(),
        origin: 'http://localhost:3000', cookie: `${cookieName}=${cookies.get(cookieName)}`,
      },
      user: { id: 'user-id', sessionId: 'session-id' },
    });
    let finishActivity!: () => void;
    const activityPending = new Promise<void>((resolve) => { finishActivity = resolve; });
    let refreshes = 0;
    const service = {
      recordActivity: async (sessionId: string, userId: string, requestedPortal: string) => {
        assert.equal(sessionId, 'session-id');
        assert.equal(userId, 'user-id');
        assert.equal(requestedPortal, portal);
        await activityPending;
        return { expiresAt, lastActivityAt: Date.now() };
      },
      refreshToken: async (token: string, _rotationId: string, requestedPortal: string) => {
        assert.equal(requestedPortal, portal);
        assert.equal(token, refreshes === 0 ? 'original-token' : 'rotated-token');
        refreshes++;
        return { accessToken: 'access-token', refreshToken: 'rotated-token', sessionExpiresAt: expiresAt };
      },
    } as unknown as AuthService;
    const controller = new AuthController(service);
    const activity: (req: unknown, res: Response) => Promise<unknown> = controller.activity.bind(controller);
    const pending = activity(request(), response);
    const refreshed = await controller.refreshToken({ refreshToken: '', rotationId: 'rotation-id' }, request(), response);
    assert.equal('refreshToken' in refreshed, false);
    finishActivity();
    await pending;
    assert.equal(cookies.get(cookieName), 'rotated-token');
    assert.equal(cookieWrites.length, 1);
    assert.equal(cookieWrites[0].options.httpOnly, true);
    assert.ok(Number(cookieWrites[0].options.maxAge) > (90 * 86400 - 5) * 1000);
    await controller.refreshToken({ refreshToken: '', rotationId: 'next-rotation-id' }, request(), response);
    assert.equal(refreshes, 2);
  });
}
