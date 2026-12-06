import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { loadConfig } from '../../lib/config.js';
import { createUser } from '../../services/auth.js';

interface SentMail { to: string; subject: string; text: string; html: string }

async function call(app: Express, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  server.close();
  return { status: res.status, body: data };
}

describe('starter credit on email verification, public catalog & forgot-password guard', () => {
  let app: Express;
  const sent: SentMail[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.SMTP_FROM = 'noreply@xlaunch.test';
    process.env.XLAUNCH_PORTAL_URL = 'https://portal.test';
    process.env.BILLING_STARTER_CREDIT_USD = '5';
    process.env.TRUST_PROXY = 'true';
    delete process.env.ALLOW_REMOTE_ADMIN_RESET;

    initDb(':memory:');
    createUser('admin@example.test', 'admin-password-123');
    app = createApp(loadConfig());

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('api.resend.com')) {
        const body = JSON.parse(String(init?.body)) as SentMail;
        sent.push(body);
        return new Response('{}', { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    delete process.env.BILLING_STARTER_CREDIT_USD;
    delete process.env.TRUST_PROXY;
  });

  it('grants starter credit atomically once upon first email verification', async () => {
    const email = 'starter@example.com';
    const password = 'strong-password-123';

    const signup = await call(app, 'POST', '/customer-api/signup', { email, password });
    expect(signup.status).toBe(201);

    const login = await call(app, 'POST', '/customer-api/login', { email, password });
    expect(login.status).toBe(200);
    const token = String(login.body?.token);

    const beforeMe = await call(app, 'GET', '/customer-api/me', undefined, { authorization: `Bearer ${token}` });
    expect(beforeMe.status).toBe(200);
    expect(beforeMe.body?.emailVerified).toBe(false);
    expect(beforeMe.body?.balanceMicros).toBe(0);

    const verifyUrl = sent.find(m => m.text.includes('/verify-email/'))?.text.match(/https:\/\/\S+\/verify-email\/([^\s]+)/);
    expect(verifyUrl?.[1]).toBeTruthy();

    const verified = await call(app, 'GET', `/customer-api/verify-email/${verifyUrl?.[1]}`);
    expect(verified.status).toBe(200);

    const afterMe = await call(app, 'GET', '/customer-api/me', undefined, { authorization: `Bearer ${token}` });
    expect(afterMe.body?.emailVerified).toBe(true);
    expect(afterMe.body?.balanceMicros).toBe(5_000_000);

    const ledger = await call(app, 'GET', '/customer-api/ledger', undefined, { authorization: `Bearer ${token}` });
    expect(ledger.status).toBe(200);
    expect((ledger.body?.entries as Array<{ reason: string; usdMicros: number }>)?.[0]).toMatchObject({
      reason: 'starter credit',
      usdMicros: 5_000_000,
    });

    // Replay of verification token cannot double-credit
    const replay = await call(app, 'GET', `/customer-api/verify-email/${verifyUrl?.[1]}`);
    expect(replay.status).toBe(410);
    const afterReplayMe = await call(app, 'GET', '/customer-api/me', undefined, { authorization: `Bearer ${token}` });
    expect(afterReplayMe.body?.balanceMicros).toBe(5_000_000);
  });

  it('serves public model catalog without admin session', async () => {
    const res = await call(app, 'GET', '/customer-api/catalog');
    expect(res.status).toBe(200);
    expect(typeof res.body?.totalModels).toBe('number');
    expect(typeof res.body?.totalProviders).toBe('number');
    expect(Array.isArray(res.body?.models)).toBe(true);
  });

  it('blocks proxied non-loopback admin forgot-password probes with 403', async () => {
    const remoteProbe = await call(app, 'POST', '/api/auth/forgot-password', {}, { 'x-forwarded-for': '203.0.113.9' });
    expect(remoteProbe.status).toBe(403);
  });
});
