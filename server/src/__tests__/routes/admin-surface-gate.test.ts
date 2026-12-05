// Verifies Sentinel #44 public-gateway hardening:
// 1) `/api/auth/*` sits behind the IP rate limiter by default.
// 2) Setting `disableAdminSurface: true` (`DISABLE_ADMIN_SURFACE=true`) closes
//    `/api/auth/*` and `/api/*` operator routers with 404 while keeping
//    `/api/ping` and `/customer-api/*` working normally.

import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { loadConfig } from '../../lib/config.js';
import { initDb } from '../../db/index.js';

async function call(app: Express, method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  server.close();
  return { status: res.status, body: data, headers: res.headers };
}

describe('public gateway admin surface gate', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('applies admin rate limit headers to /api/auth/status by default', async () => {
    const app = createApp({ ...loadConfig(), disableAdminSurface: false });
    const res = await call(app, 'GET', '/api/auth/status');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-ratelimit-limit')).toBe('600');
  });

  it('closes /api/auth/* and /api/* admin endpoints with 404 when DISABLE_ADMIN_SURFACE is active', async () => {
    const app = createApp({ ...loadConfig(), disableAdminSurface: true });

    const authStatus = await call(app, 'GET', '/api/auth/status');
    expect(authStatus.status).toBe(404);

    const authLogin = await call(app, 'POST', '/api/auth/login', { email: 'admin@example.com', password: 'test' });
    expect(authLogin.status).toBe(404);

    const adminKeys = await call(app, 'GET', '/api/keys');
    expect(adminKeys.status).toBe(404);

    const adminBilling = await call(app, 'GET', '/api/billing/settings');
    expect(adminBilling.status).toBe(404);

    // Health check stays 200 and customer API stays mounted (401 unauthenticated).
    const ping = await call(app, 'GET', '/api/ping');
    expect(ping.status).toBe(200);

    const customerMe = await call(app, 'GET', '/customer-api/me');
    expect(customerMe.status).toBe(401);
  });
});
