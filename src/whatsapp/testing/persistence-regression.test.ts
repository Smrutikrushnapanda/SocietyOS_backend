import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import type { Redis } from 'ioredis';
import { WahaWhatsAppProvider } from '../providers/waha-whatsapp.provider';
import { WhatsAppWebhookController } from '../whatsapp.controller';

test('WAHA transport and webhook contracts remain valid during storage migration', async (suite) => {
  const originalFetch = globalThis.fetch;
  const keys = ['NODE_ENV', 'WAHA_API_KEY', 'WAHA_BASE_URL', 'WAHA_SESSION_NAME', 'WAHA_WEBHOOK_SECRET'] as const;
  const originalEnv = keys.map((key) => process.env[key]);
  process.env.WAHA_API_KEY = 'fixture-api-key';
  process.env.WAHA_BASE_URL = 'http://fixture.invalid:3001';
  process.env.WAHA_SESSION_NAME = 'existing_session';
  process.env.WAHA_WEBHOOK_SECRET = 'fixture-webhook-secret';
  try {
    await suite.test('health reports actual session status and keeps existing session name', async () => {
      globalThis.fetch = async (input, init) => {
        assert.equal(String(input), 'http://fixture.invalid:3001/api/sessions/existing_session');
        assert.equal((init?.headers as Record<string, string>)['X-Api-Key'], 'fixture-api-key');
        return Response.json({ status: 'SCAN_QR_CODE', engine: { engine: 'WEBJS' } });
      };
      const health = await new WahaWhatsAppProvider().checkHealth();
      assert.equal(health.status, 'SCAN_QR_CODE');
      assert.equal(health.session, 'existing_session');
      assert.equal(health.me, undefined);
    });

    await suite.test('database/gateway outage is not reported as a connected account', async () => {
      globalThis.fetch = async () => Response.json({}, { status: 503 });
      assert.equal((await new WahaWhatsAppProvider().checkHealth()).status, 'FAILED');
      globalThis.fetch = async () => { throw new Error('fixture transport unavailable'); };
      assert.equal((await new WahaWhatsAppProvider().checkHealth()).status, 'UNKNOWN');
    });

    await suite.test('text and image calls keep API payloads and redact upstream errors from logs', async () => {
      const provider = new WahaWhatsAppProvider();
      const log: string[] = [];
      Reflect.get(provider, 'logger').warn = (message: string) => log.push(message);
      const paths: string[] = [];
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (init?.method === 'GET') return Response.json({ status: 'WORKING' });
        paths.push(new URL(url).pathname);
        const body = JSON.parse(String(init?.body));
        assert.equal(body.session, 'existing_session');
        assert.equal(body.chatId, '919000000000@c.us');
        return Response.json({ error: 'postgresql://fixture:private-secret@database/auth' }, { status: 503 });
      };
      assert.equal((await provider.sendMessage('9000000000', 'fixture text')).success, false);
      assert.equal((await provider.sendImage('9000000000', 'https://fixture.invalid/image.png')).success, false);
      assert.deepEqual(paths, ['/api/sendText', '/api/sendImage']);
      assert.equal(log.length, 2);
      assert.ok(log.every((line) => !line.includes('private-secret') && !line.includes('postgresql://')));
    });

    await suite.test('SHA-512 raw webhook verification and deduplication remain functional', async () => {
      let seen = false;
      const redis = { set: async () => { if (seen) return null; seen = true; return 'OK'; } } as unknown as Redis;
      const controller = new WhatsAppWebhookController(redis);
      const body = { id: 'fixture-event', event: 'session.status', session: 'existing_session' };
      const rawBody = Buffer.from(JSON.stringify(body));
      const signature = createHmac('sha512', process.env.WAHA_WEBHOOK_SECRET!).update(rawBody).digest('hex');
      assert.deepEqual(await controller.handleWebhook(body, undefined, undefined, { rawBody }, signature, 'sha512'), { success: true });
      assert.deepEqual(await controller.handleWebhook(body, undefined, undefined, { rawBody }, signature, 'sha512'), { success: true, deduplicated: true });
      await assert.rejects(controller.handleWebhook(body, undefined, undefined, { rawBody }, 'invalid', 'sha512'), /Invalid webhook signature/);
      process.env.NODE_ENV = 'production';
      delete process.env.WAHA_WEBHOOK_SECRET;
      await assert.rejects(controller.handleWebhook(body), /Webhook verification is not configured/);
    });

    await suite.test('production WAHA provider refuses localhost or missing HTTPS URL and accepts public HTTPS', async () => {
      process.env.NODE_ENV = 'production';
      let fetchCalled = false;
      globalThis.fetch = async (input) => {
        fetchCalled = true;
        assert.equal(String(input), 'https://waha.example.onrender.com/api/sessions/existing_session');
        return Response.json({ status: 'WORKING' });
      };
      for (const bad of ['', 'http://127.0.0.1:3001', 'http://localhost:3001', 'http://waha.example.com']) {
        process.env.WAHA_BASE_URL = bad;
        const provider = new WahaWhatsAppProvider();
        const health = await provider.checkHealth();
        assert.equal(health.status, 'FAILED');
        assert.equal(fetchCalled, false);
        assert.equal((await provider.sendMessage('9000000000', 'fixture')).success, false);
        assert.equal(fetchCalled, false);
      }
      process.env.WAHA_BASE_URL = 'https://waha.example.onrender.com/';
      const okProvider = new WahaWhatsAppProvider();
      const okHealth = await okProvider.checkHealth();
      assert.equal(okHealth.status, 'WORKING');
      assert.equal(fetchCalled, true);
    });
  } finally {
    globalThis.fetch = originalFetch;
    keys.forEach((key, index) => { if (originalEnv[index] === undefined) delete process.env[key]; else process.env[key] = originalEnv[index]; });
  }
});
