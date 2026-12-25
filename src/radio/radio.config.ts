import { ServiceUnavailableException } from '@nestjs/common';

export interface RadioConfig {
  url: string;
  apiUrl: string;
  key: string;
  secret: string;
}

// Local-only until server-enforced floor control and session eviction are ready.
export function radioConfig(env: NodeJS.ProcessEnv = process.env): RadioConfig {
  if (env.NODE_ENV !== 'development' || env.LIVEKIT_ENABLED !== 'true') {
    throw new ServiceUnavailableException('Radio development service is not enabled');
  }
  const url = env.LIVEKIT_URL;
  const key = env.LIVEKIT_API_KEY;
  const secret = env.LIVEKIT_API_SECRET;
  if (!url || !key || !secret) {
    throw new ServiceUnavailableException('Radio server configuration is missing');
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch {
    throw new ServiceUnavailableException('Invalid radio server configuration');
  }
  if (parsed.protocol !== 'ws:' || !['localhost', '127.0.0.1'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new ServiceUnavailableException('Radio development server must use loopback');
  }
  return { url: parsed.origin, apiUrl: parsed.origin.replace(/^ws:/, 'http:'), key, secret };
}