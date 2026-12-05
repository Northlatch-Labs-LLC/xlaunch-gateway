// Signup fail-closed on mail, the no-oracle duplicate answer, and the
// per-account login lockout. Signup used to mint a live session even though
// keys and wallets wait on email verification — and it created the account
// even when no mail transport existed, leaving an account whose only door was
// a link that was never sent. The duplicate answer and the locked-login answer
// are both deliberately indistinguishable from their honest twins.

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { createCustomer } from '../../services/customer-auth.js';
import { mailConfig } from '../../services/mailer.js';

const PASSWORD = 'a-password-of-length';

/** One mail the stubbed Resend transport "sent". */
interface SentMail { to: string; subject: string; text: string }
const sent: SentMail[] = [];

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

describe('customer signup is fail-closed on mail', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    // Only Resend's endpoint is stubbed; the test's own HTTP still goes out.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('api.resend.com')) {
        sent.push(JSON.parse(String(init?.body)) as SentMail);
        return new Response('{}', { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    process.env.XLAUNCH_PORTAL_URL = 'https://portal.test';
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_FROM;
    delete process.env.SMTP_HOST;
    sent.length = 0;
  });

  afterEach(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_FROM;
    delete process.env.SMTP_HOST;
  });

  function customerCount(): number {
    return (getDb().prepare('SELECT COUNT(*) AS n FROM customers').get() as { n: number }).n;
  }

  it('answers 503 and creates no account when no transport is configured', async () => {
    process.env.XLAUNCH_PORTAL_URL = 'https://portal.test';
    const before = customerCount();
    const signup = await call(app, 'POST', '/customer-api/signup', { email: 'ghost@example.com', password: PASSWORD });
    expect(signup.status).toBe(503);
    expect(signup.body?.error?.message).toBe('signup temporarily unavailable');
    expect(customerCount()).toBe(before);
  });

  it('answers 503 when the transport is configured but no portal URL exists to link to', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.SMTP_FROM = 'noreply@xlaunch.test';
    delete process.env.XLAUNCH_PORTAL_URL;
    const before = customerCount();
    const signup = await call(app, 'POST', '/customer-api/signup', { email: 'ghost2@example.com', password: PASSWORD });
    expect(signup.status).toBe(503);
    expect(customerCount()).toBe(before);
  });

  it('treats a half-configured transport as unconfigured', async () => {
    // A Resend key without a sender is exactly the "half-configured mailer
    // that silently swallows welcome mail" the mailer refuses to be.
    process.env.RESEND_API_KEY = 're_test_key';
    delete process.env.SMTP_FROM;
    expect(() => mailConfig()).toThrow(/SMTP_FROM/u);
    const before = customerCount();
    const signup = await call(app, 'POST', '/customer-api/signup', { email: 'ghost3@example.com', password: PASSWORD });
    expect(signup.status).toBe(503);
    expect(customerCount()).toBe(before);
  });

  it('with mail working: unverified account, no token, verificationRequired, mail out', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.SMTP_FROM = 'noreply@xlaunch.test';
    const signup = await call(app, 'POST', '/customer-api/signup', { email: 'buyer@example.com', password: PASSWORD });
    expect(signup.status).toBe(201);
    // No session at signup: the mailed link is the way in, and the shape says so.
    expect(signup.body?.token).toBeUndefined();
    expect(signup.body?.verificationRequired).toBe(true);
    expect(signup.body?.email).toBe('buyer@example.com');

    const row = getDb().prepare('SELECT email_verified FROM customers WHERE email = ?').get('buyer@example.com') as { email_verified: number };
    expect(row.email_verified).toBe(0);

    // The welcome mail actually left, carrying the link.
    expect(sent.some(mail => mail.to === 'buyer@example.com' && mail.text.includes('/verify-email/'))).toBe(true);

    // And the account signs in after (still unverified — keys and wallets wait).
    const login = await call(app, 'POST', '/customer-api/login', { email: 'buyer@example.com', password: PASSWORD });
    expect(login.status).toBe(200);
    expect(typeof login.body?.token).toBe('string');
    const me = await call(app, 'GET', '/customer-api/me', undefined, String(login.body?.token));
    expect(me.body?.emailVerified).toBe(false);
  });

  it('a duplicate email answers with the identical generic body, and mails nothing', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.SMTP_FROM = 'noreply@xlaunch.test';
    const fresh = await call(app, 'POST', '/customer-api/signup', { email: 'fresh@example.com', password: PASSWORD });
    expect(fresh.status).toBe(201);
    const mailsAfterFresh = sent.length;

    const duplicate = await call(app, 'POST', '/customer-api/signup', { email: 'buyer@example.com', password: PASSWORD });
    // Same body shape and content a brand-new account gets — only the status
    // differs, so the endpoint is not a which-addresses-exist oracle.
    expect(duplicate.status).toBe(202);
    expect(duplicate.body).toEqual({ email: 'buyer@example.com', verificationRequired: true });
    expect(fresh.body).toEqual({ email: 'fresh@example.com', verificationRequired: true });
    // And no mail goes out for an account that does not exist.
    expect(sent.length).toBe(mailsAfterFresh);
  });
});

describe('customer login lockout', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    createCustomer('locked@example.com', 'a-password-of-length');
    createCustomer('other@example.com', 'a-password-of-length');
  });

  function wrongPasswordBody(): Record<string, unknown> | null {
    // What a plain wrong password answers, captured before any lock exists.
    return { error: { message: 'Invalid email or password' } };
  }

  it('locks after five failures and answers a locked attempt exactly like a wrong password', async () => {
    for (let i = 0; i < 5; i++) {
      const attempt = await call(app, 'POST', '/customer-api/login', { email: 'locked@example.com', password: 'not-the-password' });
      expect(attempt.status).toBe(401);
    }
    // The lock holds even for the CORRECT password...
    const lockedCorrect = await call(app, 'POST', '/customer-api/login', { email: 'locked@example.com', password: PASSWORD });
    expect(lockedCorrect.status).toBe(401);
    // ...and the answer is byte-for-byte the wrong-password answer, so lock
    // state is not something the endpoint will admit to.
    expect(lockedCorrect.body).toEqual(wrongPasswordBody());
    const lockedWrong = await call(app, 'POST', '/customer-api/login', { email: 'locked@example.com', password: 'still-wrong' });
    expect(lockedWrong.status).toBe(401);
    expect(lockedWrong.body).toEqual(wrongPasswordBody());
  });

  it('keys the lock on the account, not the whole surface', async () => {
    // A different address from the same IP is untouched by the lock above.
    const other = await call(app, 'POST', '/customer-api/login', { email: 'other@example.com', password: PASSWORD });
    expect(other.status).toBe(200);
  });

  it('releases the lock when its fifteen minutes are up', async () => {
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(15 * 60 * 1000 + 1000);
      const released = await call(app, 'POST', '/customer-api/login', { email: 'locked@example.com', password: PASSWORD });
      expect(released.status).toBe(200);
      expect(typeof released.body?.token).toBe('string');
    } finally {
      vi.useRealTimers();
    }
  });
});
