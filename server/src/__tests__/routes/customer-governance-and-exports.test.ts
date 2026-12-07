import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { createCustomer, createCustomerSession, issueEmailVerification, verifyEmailToken } from '../../services/customer-auth.js';
import { chargeUsage, isSafeAlertWebhookUrl, postLedger, setBillingEnabled } from '../../services/billing.js';

let app: Express;
let base: string;
let server: http.Server;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  setBillingEnabled(true);
  app = createApp();
  server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as import('node:net').AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
});

function verifyAccount(customerId: number): void {
  const ver = issueEmailVerification(customerId);
  if (!ver.ok) throw new Error('verification failed');
  verifyEmailToken(ver.verification.token);
}

describe('customer self-serve governance, CSV ledger, NOWPayments receipt & low-balance alerts', () => {
  it('supports key budgets/allowlists CRUD, budget prefs with SSRF guard, and tenant isolation', async () => {
    const owner = createCustomer('owner@example.com', 'long-enough-pw-1');
    const other = createCustomer('other@example.com', 'long-enough-pw-2');
    verifyAccount(owner.id);
    verifyAccount(other.id);
    const ownerTok = createCustomerSession(owner.id);
    const otherTok = createCustomerSession(other.id);

    const kRes = await fetch(`${base}/customer-api/keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'cursor-key', tokenCap: 50_000, capPeriod: 'day', allowedModels: ['gpt-4.1*'] }),
    });
    expect(kRes.status).toBe(201);
    const kJson = await kRes.json() as { id: number; tokenCap: number; capPeriod: string; allowedModels: string[] };
    expect(kJson.tokenCap).toBe(50_000);
    expect(kJson.capPeriod).toBe('day');
    expect(kJson.allowedModels).toEqual(['gpt-4.1*']);

    // Cross-customer PATCH must 404
    const crossPatch = await fetch(`${base}/customer-api/keys/${kJson.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${otherTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(crossPatch.status).toBe(404);

    // Owner can update limits and disable/enable
    const patchRes = await fetch(`${base}/customer-api/keys/${kJson.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokenCap: 100_000, capPeriod: 'month', allowedModels: ['claude-*', 'gpt-4.1*'], enabled: true }),
    });
    expect(patchRes.status).toBe(200);
    const updated = await patchRes.json() as { tokenCap: number; capPeriod: string; allowedModels: string[] };
    expect(updated.tokenCap).toBe(100_000);
    expect(updated.capPeriod).toBe('month');
    expect(updated.allowedModels).toEqual(['claude-*', 'gpt-4.1*']);

    // SSRF rejection on non-https / private IP webhook URLs
    expect(isSafeAlertWebhookUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isSafeAlertWebhookUrl('https://10.0.0.1/hook')).toBe(false);
    expect(isSafeAlertWebhookUrl('https://localhost/hook')).toBe(false);
    expect(isSafeAlertWebhookUrl('https://hooks.slack.com/services/T00/B00/XXX')).toBe(true);

    const badWebhook = await fetch(`${base}/customer-api/budget`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertWebhookUrl: 'https://192.168.1.50/hook' }),
    });
    expect(badWebhook.status).toBe(400);

    const goodBudget = await fetch(`${base}/customer-api/budget`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountTokenCap: 500_000,
        accountCapPeriod: 'month',
        lowBalanceAlertMicros: 2_000_000,
        alertWebhookUrl: 'https://hooks.slack.com/services/T00/B00/XXX',
      }),
    });
    expect(goodBudget.status).toBe(200);

    const meRes = await fetch(`${base}/customer-api/me`, {
      headers: { Authorization: `Bearer ${ownerTok}` },
    });
    const me = await meRes.json() as {
      accountCap: { cap: number; period: string };
      lowBalanceAlertMicros: number;
      alertWebhookUrl: string;
    };
    expect(me.accountCap.cap).toBe(500_000);
    expect(me.accountCap.period).toBe('month');
    expect(me.lowBalanceAlertMicros).toBe(2_000_000);
    expect(me.alertWebhookUrl).toBe('https://hooks.slack.com/services/T00/B00/XXX');
  });

  it('exports RFC-4180 formula-safe CSV ledger and printable NOWPayments receipts with isolation', async () => {
    const alice = createCustomer('alice-csv@example.com', 'long-enough-pw-1');
    const bob = createCustomer('bob-csv@example.com', 'long-enough-pw-2');
    verifyAccount(alice.id);
    const aliceTok = createCustomerSession(alice.id);
    const bobTok = createCustomerSession(bob.id);

    postLedger(alice.id, { kind: 'credit', usdMicros: 25_000_000, reason: '=SUM(A1:A2), "NOWPayments"' });
    postLedger(alice.id, { kind: 'debit', usdMicros: 500_000, reason: 'inference', inputTokens: 1000, outputTokens: 250 });

    const csvRes = await fetch(`${base}/customer-api/ledger.csv`, {
      headers: { Authorization: `Bearer ${aliceTok}` },
    });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const csv = await csvRes.text();
    expect(csv.split('\n')[0]).toBe('id,created_at,kind,reason,input_tokens,output_tokens,usd_micros,signed_usd');
    // Formula prefix neutralized and quotes escaped
    expect(csv).toContain(`"'=SUM(A1:A2), ""NOWPayments"""`);
    expect(csv).toContain('25.000000');
    expect(csv).toContain('-0.500000');

    // Seed a NOWPayments invoice for Alice
    getDb().prepare(`
      INSERT INTO customer_invoices (order_id, invoice_id, customer_id, amount_cents, usd_micros, pay_currency, sandbox, status, payment_id)
      VALUES ('ord_alice_1', 'inv_123', ?, 2500, 25000000, 'usdcbase', 0, 'finished', 'pay_999')
    `).run(alice.id);

    const receiptJson = await fetch(`${base}/customer-api/invoices/ord_alice_1/receipt`, {
      headers: { Authorization: `Bearer ${aliceTok}`, Accept: 'application/json' },
    });
    expect(receiptJson.status).toBe(200);
    const r = await receiptJson.json() as { receiptNumber: string; amountUsd: string; paymentProcessor: string };
    expect(r.receiptNumber).toBe('ord_alice_1');
    expect(r.amountUsd).toBe('25.00');
    expect(r.paymentProcessor).toBe('NOWPayments');

    const receiptHtml = await fetch(`${base}/customer-api/invoices/ord_alice_1/receipt?format=html`, {
      headers: { Authorization: `Bearer ${aliceTok}` },
    });
    expect(receiptHtml.status).toBe(200);
    expect(receiptHtml.headers.get('content-type')).toContain('text/html');
    const html = await receiptHtml.text();
    expect(html).toContain('ord_alice_1');
    expect(html).toContain('$25.00 USD');

    // Bob cannot read Alice's receipt
    const crossReceipt = await fetch(`${base}/customer-api/invoices/ord_alice_1/receipt`, {
      headers: { Authorization: `Bearer ${bobTok}` },
    });
    expect(crossReceipt.status).toBe(404);
  });

  it('fires low-balance webhook once when a debit crosses below low_balance_alert_micros', async () => {
    const received: Array<{ event: string; balanceMicros: number; thresholdMicros: number }> = [];
    const hookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c as Buffer));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { event: string; balanceMicros: number; thresholdMicros: number });
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>(resolve => hookServer.listen(0, '127.0.0.1', () => resolve()));
    const hookPort = (hookServer.address() as import('node:net').AddressInfo).port;
    const hookUrl = `http://127.0.0.1:${hookPort}/alert`;

    try {
      const c = createCustomer('webhook-alert@example.com', 'long-enough-pw-1');
      verifyAccount(c.id);
      const tok = createCustomerSession(c.id);
      postLedger(c.id, { kind: 'credit', usdMicros: 3_000_000, reason: 'topup' });
      const keyRes = await fetch(`${base}/customer-api/keys`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'alert-test' }),
      });
      const { id: profileId } = await keyRes.json() as { id: number };

      const budgetRes = await fetch(`${base}/customer-api/budget`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lowBalanceAlertMicros: 2_000_000, alertWebhookUrl: hookUrl }),
      });
      expect(budgetRes.status).toBe(200);

      // Debit 500k -> 2.5M (still above 2M threshold -> no alert)
      chargeUsage(profileId, 100, 100, 500_000);
      await new Promise(r => setTimeout(r, 40));
      expect(received.length).toBe(0);

      // Debit 1M -> 1.5M (crosses 2M threshold -> alert fires)
      chargeUsage(profileId, 100, 100, 1_000_000);
      await new Promise(r => setTimeout(r, 80));
      expect(received.length).toBe(1);
      expect(received[0].event).toBe('xlaunch.balance.low');
      expect(received[0].balanceMicros).toBe(1_500_000);
      expect(received[0].thresholdMicros).toBe(2_000_000);
    } finally {
      await new Promise<void>(resolve => hookServer.close(() => resolve()));
    }
  });
});
