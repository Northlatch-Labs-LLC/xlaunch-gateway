import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import {
  completePasswordReset,
  createCustomer,
  createCustomerSession,
  createPasswordReset,
  hashToken,
} from '../../services/customer-auth.js';
import {
  mintHarnessAccess,
  pruneExpiredHarnessAccess,
  verifyHarnessAccess,
} from '../../services/harness-access.js';
import { mailConfig } from '../../services/mailer.js';

const EMAIL = 'harness@example.com';
const PASSWORD = 'a-tidy-password-1';

async function call(app: Express, method: string, path: string, body?: unknown, bearer?: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  server.close();
  return { status: res.status, body: data };
}

describe('hosted harness access', () => {
  let app: Express;
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.XLAUNCH_HARNESS_URL;
    initDb(':memory:');
    app = createApp();
    createCustomer(EMAIL, PASSWORD);
  });

  it('mints a token for a signed-in customer and verifies it back', async () => {
    const session = createCustomerSession(1);
    const minted = await call(app, 'POST', '/customer-api/harness-access', {}, session);
    expect(minted.status).toBe(200);
    expect(typeof minted.body?.token).toBe('string');
    expect(minted.body?.url).toBeUndefined();

    const verified = await call(app, 'POST', '/customer-api/harness-verify', { token: minted.body?.token });
    expect(verified.status).toBe(200);
    // The answer carries nothing but liveness: this endpoint is
    // unauthenticated, and the account's address rides no stranger's probe.
    expect(verified.body).toEqual({ ok: true });
  });

  it('builds the access URL when the harness origin is configured', async () => {
    process.env.XLAUNCH_HARNESS_URL = 'https://harness.example.work/';
    try {
      const session = createCustomerSession(1);
      const minted = await call(app, 'POST', '/customer-api/harness-access', {}, session);
      expect(minted.status).toBe(200);
      expect(String(minted.body?.url)).toMatch(/^https:\/\/harness\.example\.work\/auth\/access\/[A-Za-z0-9_-]+$/);
    } finally {
      delete process.env.XLAUNCH_HARNESS_URL;
    }
  });

  it('refuses strangers on the mint route and bogus tokens on verify', async () => {
    expect((await call(app, 'POST', '/customer-api/harness-access', {})).status).toBe(401);

    const bad = await call(app, 'POST', '/customer-api/harness-verify', { token: 'not-a-token' });
    expect(bad.status).toBe(401);
    expect(bad.body?.ok).toBe(false);

    const missing = await call(app, 'POST', '/customer-api/harness-verify', {});
    expect(missing.status).toBe(401);
  });

  it('keeps a token working across repeated use but not past its expiry', async () => {
    const session = createCustomerSession(1);
    const minted = await call(app, 'POST', '/customer-api/harness-access', {}, session);
    const token = minted.body?.token as string;
    for (let i = 0; i < 3; i += 1) {
      const again = await call(app, 'POST', '/customer-api/harness-verify', { token });
      expect(again.status).toBe(200);
      expect(again.body?.ok).toBe(true);
    }
    // Expire every live token for the account directly, then verify refuses.
    const { getDb } = await import('../../db/index.js');
    getDb().prepare('UPDATE customer_harness_access SET expires_at_ms = ?').run(0);
    const expired = await call(app, 'POST', '/customer-api/harness-verify', { token });
    expect(expired.status).toBe(401);
  });

  it('signing out revokes the harness tokens of the session that signed out', async () => {
    getDb().prepare('DELETE FROM customer_harness_access').run();
    const session = createCustomerSession(1);
    const minted = await call(app, 'POST', '/customer-api/harness-access', {}, session);
    const token = minted.body?.token as string;
    expect(verifyHarnessAccess(token)).not.toBeNull();

    await call(app, 'POST', '/customer-api/logout', {}, session);

    // A harness link that outlives its session is a credential left behind.
    expect(verifyHarnessAccess(token)).toBeNull();
  });

  it('completing a password reset revokes the harness tokens too', () => {
    getDb().prepare('DELETE FROM customer_harness_access').run();
    const minted = mintHarnessAccess(1);
    expect(verifyHarnessAccess(minted.token)).not.toBeNull();

    const reset = createPasswordReset(EMAIL);
    expect(reset).not.toBeNull();
    const done = completePasswordReset(reset!.token, 'a-new-password-1');
    expect(done.ok).toBe(true);

    // Same rule as the sessions: someone resetting a password fears the
    // account is not theirs alone, and every old credential answers for it.
    expect(verifyHarnessAccess(minted.token)).toBeNull();
  });

  it('caps live tokens at five and refuses further mints with a 409', async () => {
    getDb().prepare('DELETE FROM customer_harness_access').run();
    const session = createCustomerSession(1);
    for (let i = 0; i < 5; i += 1) {
      const minted = await call(app, 'POST', '/customer-api/harness-access', {}, session);
      expect(minted.status, `mint ${String(i + 1)}`).toBe(200);
    }
    const sixth = await call(app, 'POST', '/customer-api/harness-access', {}, session);
    expect(sixth.status).toBe(409);
    expect(sixth.body?.error?.message).toBe('harness token limit reached');

    // The emailed path refuses the same way, before any mail pretends to go.
    const emailed = await call(app, 'POST', '/customer-api/harness-access/email', {}, session);
    expect(emailed.status).toBe(409);

    // An expired row no longer counts, so expiry opens a slot by itself.
    getDb().prepare('UPDATE customer_harness_access SET expires_at_ms = ?').run(Date.now() - 1);
    expect((await call(app, 'POST', '/customer-api/harness-access', {}, session)).status).toBe(200);
  });

  it('lists the own live tokens, and only the own live tokens', async () => {
    getDb().prepare('DELETE FROM customer_harness_access').run();
    createCustomer('harness-2@example.com', 'a-tidy-password-1');
    const session = createCustomerSession(1);
    const other = createCustomerSession(2);

    await call(app, 'POST', '/customer-api/harness-access', {}, session);
    await call(app, 'POST', '/customer-api/harness-access', {}, other);

    const list = await call(app, 'GET', '/customer-api/harness-access', undefined, session);
    expect(list.status).toBe(200);
    const rows = list.body as { id: number; createdAt: string; expiresAtMs: number }[];
    expect(rows).toHaveLength(1);
    expect(typeof rows[0]?.createdAt).toBe('string');
    expect(rows[0]?.expiresAtMs).toBeGreaterThan(Date.now());

    // The other account sees its own single row, never the first account's.
    const otherList = await call(app, 'GET', '/customer-api/harness-access', undefined, other);
    expect(otherList.body).toHaveLength(1);
    expect((otherList.body as { id: number }[])[0]?.id).not.toBe(rows[0]?.id);
    // And a stranger is a stranger.
    expect((await call(app, 'GET', '/customer-api/harness-access')).status).toBe(401);
  });

  it('revokes one own token by id, and another account id reads as not found', async () => {
    getDb().prepare('DELETE FROM customer_harness_access').run();
    createCustomer('harness-3@example.com', 'a-tidy-password-1');
    const session = createCustomerSession(1);
    const other = createCustomerSession(3);

    const minted = await call(app, 'POST', '/customer-api/harness-access', {}, session);
    const id = ((await call(app, 'GET', '/customer-api/harness-access', undefined, session)).body as { id: number }[])[0]?.id as number;
    expect(id).toBeGreaterThan(0);

    // Another account cannot revoke what is not theirs...
    expect((await call(app, 'DELETE', `/customer-api/harness-access/${String(id)}`, {}, other)).status).toBe(404);
    // ...the owner can, once.
    expect((await call(app, 'DELETE', `/customer-api/harness-access/${String(id)}`, {}, session)).status).toBe(200);
    expect((await call(app, 'DELETE', `/customer-api/harness-access/${String(id)}`, {}, session)).status).toBe(404);
    // And the revoked token is dead for the harness too.
    expect((await call(app, 'POST', '/customer-api/harness-verify', { token: minted.body?.token })).status).toBe(401);
    // A nonsense id is a 400, not a crash.
    expect((await call(app, 'DELETE', '/customer-api/harness-access/not-a-number', {}, session)).status).toBe(400);
  });

  it('the prune collects expired rows and leaves live ones', () => {
    getDb().prepare('DELETE FROM customer_harness_access').run();
    const keep = mintHarnessAccess(1);
    const stale = mintHarnessAccess(1);
    getDb().prepare('UPDATE customer_harness_access SET expires_at_ms = ? WHERE token_hash = ?')
      .run(Date.now() - 1, hashToken(stale.token));

    expect(pruneExpiredHarnessAccess()).toBe(1);
    expect(verifyHarnessAccess(keep.token)).not.toBeNull();
    expect(verifyHarnessAccess(stale.token)).toBeNull();
    expect(pruneExpiredHarnessAccess()).toBe(0);
  });

  it('selects the resend transport from RESEND_API_KEY and demands a sender', () => {
    process.env.RESEND_API_KEY = 're_test';
    delete process.env.SMTP_FROM;
    expect(() => mailConfig()).toThrow(/SMTP_FROM/u);
    process.env.SMTP_FROM = 'no-reply@xlaunch.work';
    expect(mailConfig()?.driver).toBe('resend');
    delete process.env.RESEND_API_KEY;
    process.env.SMTP_HOST = 'smtp.example.com';
    expect(mailConfig()?.driver).toBe('smtp');
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM;
  });

  it('sends no mail and fails no surface while SMTP is unconfigured', async () => {
    expect(mailConfig()).toBeNull();
    const session = createCustomerSession(1);
    const emailed = await call(app, 'POST', '/customer-api/harness-access/email', {}, session);
    // No harness origin configured in this suite: the route says so rather
    // than pretending an email went out.
    expect(emailed.status).toBe(503);
    // Signup is fail-closed on mail now: an account whose verification link
    // could never be sent is not created at all.
    const signup = await call(app, 'POST', '/customer-api/signup', { email: 'welcome@example.com', password: PASSWORD });
    expect(signup.status).toBe(503);
  });
});
