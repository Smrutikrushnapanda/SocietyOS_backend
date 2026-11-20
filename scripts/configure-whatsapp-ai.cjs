const path = require('node:path');
require('dotenv').config({
  path: path.join(__dirname, '..', '.env'),
  quiet: true,
});

async function configure() {
  const baseUrl = (
    process.env.WAHA_BASE_URL ||
    process.env.WHATSAPP_BASE_URL ||
    'http://127.0.0.1:3001'
  ).replace(/\/+$/, '');
  const session =
    process.env.WAHA_SESSION_NAME || process.env.WHATSAPP_SESSION_NAME;
  const secret = process.env.WAHA_WEBHOOK_SECRET?.trim();
  const webhookUrl = process.env.WHATSAPP_AI_WEBHOOK_URL?.trim();
  if (!session || !secret || !webhookUrl)
    throw new Error(
      'Configure WAHA_SESSION_NAME, WAHA_WEBHOOK_SECRET and WHATSAPP_AI_WEBHOOK_URL first.',
    );
  const target = new URL(webhookUrl);
  const gateway = new URL(baseUrl);
  if (
    ![target, gateway].every(
      (url) =>
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash,
    )
  )
    throw new Error(
      'Webhook and gateway URLs must be HTTP(S) URLs without credentials or query parameters.',
    );
  if (
    process.env.NODE_ENV?.trim().toLowerCase() === 'production' &&
    [target, gateway].some((url) => url.protocol !== 'https:')
  )
    throw new Error('Production webhook and gateway URLs require HTTPS.');
  const headers = {
    'Content-Type': 'application/json',
    'X-Api-Key': process.env.WAHA_API_KEY || process.env.WHATSAPP_API_KEY || '',
  };
  const url = `${baseUrl}/api/sessions/${encodeURIComponent(session)}`;
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw new Error(
      `WAHA session inspection failed (HTTP ${response.status}).`,
    );
  const current = await response.json();
  const hooks = Array.isArray(current.config?.webhooks)
    ? current.config.webhooks
    : [];
  const existing = hooks.find((hook) => hook.url === webhookUrl);
  const hook = {
    ...existing,
    url: webhookUrl,
    events: [
      ...new Set([
        ...(existing?.events || []),
        'session.status',
        'message.ack',
        'message',
      ]),
    ],
    hmac: { key: secret },
    retries: { policy: 'exponential', delaySeconds: 2, attempts: 8 },
  };
  if (!process.argv.includes('--apply')) {
    console.log(
      JSON.stringify({
        apply: false,
        sessionStatus: current.status,
        events: hook.events,
        signed: true,
        instruction:
          'Run with --apply to save this webhook. Existing session configuration and unrelated webhooks are preserved.',
      }),
    );
    return;
  }
  const updated = await fetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      name: session,
      config: {
        ...(current.config || {}),
        webhooks: [...hooks.filter((item) => item.url !== webhookUrl), hook],
      },
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!updated.ok) {
    await updated.body?.cancel();
    throw new Error(`WAHA webhook update failed (HTTP ${updated.status}).`);
  }
  await updated.body?.cancel();
  for (let attempt = 0; attempt < 24; attempt++) {
    const check = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!check.ok)
      throw new Error(
        `WAHA webhook verification failed (HTTP ${check.status}).`,
      );
    const data = await check.json();
    const saved = data.config?.webhooks?.find(
      (item) => item.url === webhookUrl,
    );
    if (
      data.status === 'WORKING' &&
      saved?.events?.includes('message') &&
      saved.hmac?.key === secret
    ) {
      console.log(
        JSON.stringify({
          applied: true,
          sessionStatus: data.status,
          incomingMessages: true,
          signed: true,
        }),
      );
      return;
    }
    if (['SCAN_QR_CODE', 'FAILED', 'STOPPED'].includes(data.status))
      throw new Error(
        `Webhook saved; session is ${data.status}. Check WAHA before testing.`,
      );
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error(
    'Webhook saved; session has not returned to WORKING yet. Check WAHA.',
  );
}

configure().catch((error) => {
  // Network exceptions may embed URL credentials or upstream response bodies.
  const message =
    error instanceof Error &&
    /^(Configure |Webhook |WAHA |Production |Webhook and gateway )/.test(
      error.message,
    )
      ? error.message
      : 'WhatsApp webhook configuration failed. Check gateway connectivity and configuration.';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
