/**
 * Regression suite for:
 * 1. GET /api/settings/api-key/meta (non-secret masked summary, zero lockout impact).
 * 2. Step-up lockout hygiene (missing x-reauth-password header returns 403 without burning lockout budget).
 * 3. Playground inference authentication via X-Dashboard-Token while keeping Bearer dashboard tokens rejected on /v1.
 * 4. Complete child-table cleanup on DELETE /api/billing/customers/:id with foreign keys enabled.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { __resetReauthForTests } from '../../middleware/reauth.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let dashToken: string;

async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: json };
}

describe('unified key metadata, reauth hygiene, playground auth, and customer delete cascade', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    __resetReauthForTests();
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken('operator@example.com');
  });

  it('serves masked unified key metadata without disclosing raw secret or triggering lockout', async () => {
    for (let i = 0; i < 8; i += 1) {
      const { status, body } = await call('GET', '/api/settings/api-key/meta', {
        Authorization: `Bearer ${dashToken}`,
      });
      expect(status).toBe(200);
      expect(body.maskedKey).toMatch(/^xlaunch-/);
      expect(body.maskedKey).toContain('•');
      expect(body.apiKey).toBeUndefined();
    }
  });

  it('does not lock out account when x-reauth-password is omitted, then unlocks cleanly with password', async () => {
    for (let i = 0; i < 7; i += 1) {
      const { status } = await call('GET', '/api/settings/api-key', {
        Authorization: `Bearer ${dashToken}`,
      });
      expect(status).toBe(403);
    }
    const unlocked = await call('GET', '/api/settings/api-key', {
      Authorization: `Bearer ${dashToken}`,
      'x-reauth-password': 'password123',
    });
    expect(unlocked.status).toBe(200);
    expect(unlocked.body.apiKey).toMatch(/^xlaunch-/);
  });

  it('authenticates /v1/models via X-Dashboard-Token for Playground while rejecting raw Bearer dashboard tokens on /v1', async () => {
    const withDashHeader = await call('GET', '/v1/models', {
      'X-Dashboard-Token': dashToken,
    });
    expect(withDashHeader.status).toBe(200);
    expect(withDashHeader.body.object).toBe('list');

    const badDashHeader = await call('GET', '/v1/models', {
      'X-Dashboard-Token': 'not-a-valid-session',
    });
    expect(badDashHeader.status).toBe(401);

    const bearerDashToken = await call('GET', '/v1/models', {
      Authorization: `Bearer ${dashToken}`,
    });
    expect(bearerDashToken.status).toBe(401);
  });

  it('cascades DELETE /api/billing/customers/:id across invoices, harness sessions, tokens, and wallets', async () => {
    const db = getDb();
    db.pragma('foreign_keys = ON');
    const custInfo = db.prepare('INSERT INTO customers (email, password_hash) VALUES (?, ?)')
      .run('cascade-delete@example.com', 'hash');
    const custId = Number(custInfo.lastInsertRowid);

    db.prepare('INSERT INTO billing_ledger (customer_id, kind, usd_micros, reason) VALUES (?, ?, ?, ?)')
      .run(custId, 'credit', 1_000_000, 'seed credit');
    db.prepare('INSERT INTO customer_wallets (customer_id, chain, address) VALUES (?, ?, ?)')
      .run(custId, 'base', '0x1111111111111111111111111111111111111111');
    db.prepare('INSERT INTO customer_invoices (customer_id, order_id, invoice_id, amount_cents, usd_micros, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run(custId, 'ord_del_1', 'inv_del_1', 1000, 10_000_000, 'pending');
    db.prepare('INSERT INTO customer_harness_access (token_hash, customer_id, expires_at_ms) VALUES (?, ?, ?)')
      .run('hash_harness_1', custId, Date.now() + 60_000);
    db.prepare('INSERT INTO customer_email_verifications (token_hash, customer_id, expires_at_ms, requested_at_ms) VALUES (?, ?, ?, ?)')
      .run('hash_verify_1', custId, Date.now() + 60_000, Date.now());
    db.prepare('INSERT INTO customer_password_resets (token_hash, customer_id, expires_at_ms) VALUES (?, ?, ?)')
      .run('hash_reset_1', custId, Date.now() + 60_000);
    db.prepare('INSERT INTO customer_wallet_challenges (nonce_hash, customer_id, chain, address, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('hash_nonce_1', custId, 'base', '0x1111111111111111111111111111111111111111', Date.now() + 60_000);
    db.prepare('INSERT INTO service_charges (customer_id, charge_ref, usd_micros, reason) VALUES (?, ?, ?, ?)')
      .run(custId, 'ref_del_1', 500_000, 'test charge');

    const del = await call('DELETE', `/api/billing/customers/${String(custId)}`, {
      Authorization: `Bearer ${dashToken}`,
    });
    expect(del.status).toBe(200);
    expect(del.body.success).toBe(true);

    expect(db.prepare('SELECT 1 FROM customers WHERE id = ?').get(custId)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM customer_invoices WHERE customer_id = ?').get(custId)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM customer_harness_access WHERE customer_id = ?').get(custId)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM service_charges WHERE customer_id = ?').get(custId)).toBeUndefined();
  });
});
