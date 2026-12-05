import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { createCustomer, createCustomerSession } from '../../services/customer-auth.js';
import { signNowPaymentsPayload } from '../../services/nowpayments.js';

const IPN_SECRET = 'nowpayments_test_ipn_secret_64chars_00000000000000000000000000';
const API_KEY = 'nowpayments_test_api_key';

async function call(
  app: Express,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  server.close();
  return { status: res.status, body: data };
}

describe('NOWPayments checkout, IPN webhook, and sandbox simulation', () => {
  let app: Express;
  let verifiedToken = '';
  let verifiedCustomerId = 0;
  let unverifiedToken = '';
  const realFetch = globalThis.fetch;
  const upstreamCalls: Array<{ url: string; apiKey: string | null; body: Record<string, unknown> }> = [];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.PUBLIC_URL = 'https://gateway.test';
    process.env.XLAUNCH_PORTAL_URL = 'https://gateway.test/portal';
    initDb(':memory:');
    app = createApp();

    const verified = createCustomer('verified@example.com', 'long-enough-password');
    getDb().prepare('UPDATE customers SET email_verified = 1 WHERE id = ?').run(verified.id);
    verifiedCustomerId = verified.id;
    verifiedToken = createCustomerSession(verified.id);

    const unverified = createCustomer('unverified@example.com', 'long-enough-password');
    unverifiedToken = createCustomerSession(unverified.id);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('nowpayments.io/v1/invoice')) {
        const headers = new Headers(init?.headers);
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        upstreamCalls.push({ url, apiKey: headers.get('x-api-key'), body: parsedBody });
        return new Response(
          JSON.stringify({
            id: 'np_inv_9001',
            invoice_url: `https://nowpayments.io/payment/?iid=np_inv_9001&order=${String(parsedBody.order_id)}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    delete process.env.NOWPAYMENTS_API_KEY;
    delete process.env.NOWPAYMENTS_IPN_SECRET;
    delete process.env.NOWPAYMENTS_SANDBOX;
    delete process.env.NOWPAYMENTS_ENABLED;
    getDb().prepare("DELETE FROM settings WHERE key LIKE 'nowpayments_%'").run();
    upstreamCalls.length = 0;
  });

  it('refuses production invoice creation when credentials are not configured', async () => {
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('nowpayments_enabled', 'true')").run();
    const res = await call(
      app,
      'POST',
      '/customer-api/checkout',
      { amountUsd: 25 },
      { authorization: `Bearer ${verifiedToken}` },
    );
    expect(res.status).toBe(503);
  });

  it('requires verified email before creating an invoice', async () => {
    process.env.NOWPAYMENTS_SANDBOX = 'true';
    const res = await call(
      app,
      'POST',
      '/customer-api/checkout',
      { amountUsd: 25 },
      { authorization: `Bearer ${unverifiedToken}` },
    );
    expect(res.status).toBe(403);
  });

  it('creates a local sandbox invoice and simulates instant settlement when sandbox is enabled', async () => {
    process.env.NOWPAYMENTS_SANDBOX = 'true';

    const me = await call(app, 'GET', '/customer-api/me', undefined, {
      authorization: `Bearer ${verifiedToken}`,
    });
    expect(me.status).toBe(200);
    expect(me.body?.nowpayments).toEqual({
      enabled: true,
      sandbox: true,
      apiConfigured: false,
      minUsd: 5,
      maxUsd: 10000,
    });

    const created = await call(
      app,
      'POST',
      '/customer-api/checkout',
      { amountUsd: 25, payCurrency: 'usdcbase' },
      { authorization: `Bearer ${verifiedToken}` },
    );
    expect(created.status).toBe(201);
    const orderId = String(created.body?.orderId);
    expect(orderId).toMatch(/^xlg_/);
    expect(created.body?.sandbox).toBe(true);
    expect(String(created.body?.invoiceUrl)).toContain(`sandbox_order=${orderId}`);

    const sim = await call(
      app,
      'POST',
      `/customer-api/checkout/${orderId}/simulate`,
      undefined,
      { authorization: `Bearer ${verifiedToken}` },
    );
    expect(sim.status).toBe(200);
    expect(sim.body?.applied).toBe(true);
    expect(sim.body?.balanceMicros).toBe(25_000_000);

    // Re-running simulation on the same order is strictly idempotent.
    const simAgain = await call(
      app,
      'POST',
      `/customer-api/checkout/${orderId}/simulate`,
      undefined,
      { authorization: `Bearer ${verifiedToken}` },
    );
    expect(simAgain.status).toBe(200);
    expect(simAgain.body?.applied).toBe(false);
    expect(simAgain.body?.balanceMicros).toBe(25_000_000);

    // Simulation is strictly refused once sandbox mode is turned off.
    process.env.NOWPAYMENTS_SANDBOX = 'false';
    const refused = await call(
      app,
      'POST',
      `/customer-api/checkout/${orderId}/simulate`,
      undefined,
      { authorization: `Bearer ${verifiedToken}` },
    );
    expect(refused.status).toBe(403);
  });

  it('creates a live NOWPayments invoice, rejects bad IPNs, and settles finished IPN idempotently', async () => {
    process.env.NOWPAYMENTS_API_KEY = API_KEY;
    process.env.NOWPAYMENTS_IPN_SECRET = IPN_SECRET;
    process.env.NOWPAYMENTS_SANDBOX = 'false';

    const created = await call(
      app,
      'POST',
      '/customer-api/checkout',
      { amountUsd: 50, payCurrency: 'btc' },
      { authorization: `Bearer ${verifiedToken}` },
    );
    expect(created.status).toBe(201);
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]!.url).toBe('https://api.nowpayments.io/v1/invoice');
    expect(upstreamCalls[0]!.apiKey).toBe(API_KEY);
    expect(upstreamCalls[0]!.body.ipn_callback_url).toBe('https://gateway.test/webhooks/nowpayments');

    const orderId = String(created.body?.orderId);

    // Unsorted nested payload to test recursive alphabetical canonicalization.
    const waitingPayload = {
      payment_status: 'waiting',
      order_id: orderId,
      payment_id: 777001,
      pay_currency: 'btc',
      meta: { z: 1, a: 2 },
    };
    const badSig = await call(app, 'POST', '/webhooks/nowpayments', waitingPayload, {
      'x-nowpayments-sig': '0'.repeat(128),
    });
    expect(badSig.status).toBe(401);

    const waitingSig = signNowPaymentsPayload(waitingPayload, IPN_SECRET);
    const waitingRes = await call(app, 'POST', '/webhooks/nowpayments', waitingPayload, {
      'x-nowpayments-sig': waitingSig,
    });
    expect(waitingRes.status).toBe(200);
    expect(waitingRes.body?.applied).toBe(false);
    expect(waitingRes.body?.status).toBe('waiting');

    const finishedPayload = {
      payment_id: '777001',
      payment_status: 'finished',
      order_id: orderId,
      pay_currency: 'btc',
      actually_paid: 0.00055,
    };
    const finishedSig = signNowPaymentsPayload(finishedPayload, IPN_SECRET);
    const finishedRes = await call(app, 'POST', '/webhooks/nowpayments', finishedPayload, {
      'x-nowpayments-sig': finishedSig,
    });
    expect(finishedRes.status).toBe(201);
    expect(finishedRes.body?.applied).toBe(true);
    expect(finishedRes.body?.status).toBe('finished');

    // Duplicate IPN delivery must be a 200 no-op (still 25M + 50M = 75M micros).
    const dupRes = await call(app, 'POST', '/webhooks/nowpayments', finishedPayload, {
      'x-nowpayments-sig': finishedSig,
    });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body?.applied).toBe(false);

    const ledger = await call(app, 'GET', '/customer-api/ledger', undefined, {
      authorization: `Bearer ${verifiedToken}`,
    });
    expect(ledger.status).toBe(200);
    expect(ledger.body?.balanceMicros).toBe(75_000_000);

    const payments = getDb()
      .prepare("SELECT COUNT(*) AS n FROM payments WHERE customer_id = ? AND chain = 'nowpayments'")
      .get(verifiedCustomerId) as { n: number };
    expect(payments.n).toBe(2);
  });

  it('hides treasury.sui from GET /customer-api/me while suiUsdRate <= 0 and shows it once configured', async () => {
    const { setSetting } = await import('../../db/index.js');
    const { setSuiUsdRate } = await import('../../services/billing.js');
    setSetting('payments_sui_treasury_address', `0x${'b'.repeat(64)}`);
    setSuiUsdRate(0);

    const hiddenRes = await call(app, 'GET', '/customer-api/me', undefined, {
      authorization: `Bearer ${verifiedToken}`,
    });
    expect(hiddenRes.status).toBe(200);
    expect((hiddenRes.body?.treasury as { sui: string | null })?.sui).toBeNull();
    expect(hiddenRes.body?.suiUsdRate).toBe(0);

    setSuiUsdRate(2.25);
    const shownRes = await call(app, 'GET', '/customer-api/me', undefined, {
      authorization: `Bearer ${verifiedToken}`,
    });
    expect(shownRes.status).toBe(200);
    expect((shownRes.body?.treasury as { sui: string | null })?.sui).toBe(`0x${'b'.repeat(64)}`);
    expect(shownRes.body?.suiUsdRate).toBe(2.25);
  });
});
