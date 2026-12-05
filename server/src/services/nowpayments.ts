// NOWPayments.io API v1 integration + Sandbox test payment simulation.
//
// Replaces the external Stripe checkout dependency with a gateway-native crypto
// invoice & IPN settlement flow supporting 300+ coins and a deterministic
// Sandbox test mode.
//
// Security invariants:
// - Production (`sandbox === false`) fails closed unless BOTH
//   NOWPAYMENTS_API_KEY and NOWPAYMENTS_IPN_SECRET are set.
// - IPN callbacks are verified via HMAC-SHA512 over recursively key-sorted
//   JSON using constant-time comparison (`crypto.timingSafeEqual`).
// - Crediting is atomic and idempotent through `payments`' UNIQUE(chain, tx_hash)
//   index (`chain = 'nowpayments'`, `tx_hash = paymentId`), so duplicate IPN
//   deliveries or race conditions can never double-credit an account.
// - Test simulation (`simulateSandboxOrder`) is hard-gated to `sandbox === true`
//   and only settles invoices created while `sandbox = 1`.

import crypto from 'node:crypto';
import { getDb, getSetting, setSetting } from '../db/index.js';
import { balanceOf, postLedger } from './billing.js';

const NOWPAYMENTS_PROD_API = 'https://api.nowpayments.io/v1';
const NOWPAYMENTS_SANDBOX_API = 'https://api-sandbox.nowpayments.io/v1';

const KEYS = {
  enabled: 'nowpayments_enabled',
  sandbox: 'nowpayments_sandbox',
  minUsd: 'nowpayments_min_usd',
  maxUsd: 'nowpayments_max_usd',
} as const;

const MICROS_PER_CENT = 10_000;
const FETCH_TIMEOUT_MS = 15_000;

export const ALLOWED_INVOICE_CURRENCIES = [
  'usdcbase',
  'usdcerc20',
  'usdterc20',
  'usdttrc20',
  'btc',
  'eth',
  'sol',
  'sui',
] as const;

export interface NowPaymentsConfig {
  enabled: boolean;
  sandbox: boolean;
  apiKeySet: boolean;
  ipnSecretSet: boolean;
  minUsd: number;
  maxUsd: number;
}

export interface CustomerInvoice {
  id: number;
  orderId: string;
  invoiceId: string | null;
  customerId: number;
  amountCents: number;
  usdMicros: number;
  payCurrency: string | null;
  sandbox: boolean;
  status: string;
  invoiceUrl: string | null;
  paymentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export class NowPaymentsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function envFlag(name: string): boolean | undefined {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return undefined;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function positiveSettingOrEnv(settingKey: string, envName: string, fallback: number): number {
  const stored = getSetting(settingKey);
  if (stored !== undefined) {
    const n = Number(stored);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) {
    const n = Number(fromEnv);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  return fallback;
}

function readApiKey(): string | undefined {
  const key = process.env.NOWPAYMENTS_API_KEY?.trim();
  return key ? key : undefined;
}

function readIpnSecret(): string | undefined {
  const secret = process.env.NOWPAYMENTS_IPN_SECRET?.trim();
  return secret ? secret : undefined;
}

/** Resolve the current NOWPayments configuration from DB settings + env vars. */
export function nowpaymentsConfig(): NowPaymentsConfig {
  const apiKeySet = readApiKey() !== undefined;
  const ipnSecretSet = readIpnSecret() !== undefined;

  const sandboxSetting = getSetting(KEYS.sandbox);
  const sandboxEnv = envFlag('NOWPAYMENTS_SANDBOX');
  const sandbox = sandboxSetting !== undefined
    ? sandboxSetting === 'true'
    : (sandboxEnv ?? false);

  const enabledSetting = getSetting(KEYS.enabled);
  const enabledEnv = envFlag('NOWPAYMENTS_ENABLED');
  const enabled = enabledSetting !== undefined
    ? enabledSetting === 'true'
    : (enabledEnv ?? (sandbox || (apiKeySet && ipnSecretSet)));

  const minUsd = positiveSettingOrEnv(KEYS.minUsd, 'NOWPAYMENTS_MIN_USD', 5);
  const maxUsd = Math.max(minUsd, positiveSettingOrEnv(KEYS.maxUsd, 'NOWPAYMENTS_MAX_USD', 10_000));

  return {
    enabled,
    sandbox,
    apiKeySet,
    ipnSecretSet,
    minUsd,
    maxUsd,
  };
}

/** Persist operator-managed NOWPayments preferences. Secrets stay env-only. */
export function setNowPaymentsConfig(patch: Partial<{
  enabled: boolean;
  sandbox: boolean;
  minUsd: number;
  maxUsd: number;
}>): void {
  if (patch.enabled !== undefined) setSetting(KEYS.enabled, patch.enabled ? 'true' : 'false');
  if (patch.sandbox !== undefined) setSetting(KEYS.sandbox, patch.sandbox ? 'true' : 'false');
  if (patch.minUsd !== undefined && Number.isFinite(patch.minUsd) && patch.minUsd >= 1) {
    setSetting(KEYS.minUsd, String(Math.floor(patch.minUsd)));
  }
  if (patch.maxUsd !== undefined && Number.isFinite(patch.maxUsd) && patch.maxUsd >= 1) {
    setSetting(KEYS.maxUsd, String(Math.floor(patch.maxUsd)));
  }
}

/** Recursively sort object keys alphabetically, matching NOWPayments' IPN canonicalization. */
export function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = sortKeysDeep(obj[key]);
  }
  return sorted;
}

/** Compute the expected `x-nowpayments-sig` HMAC-SHA512 hex digest for an IPN payload. */
export function signNowPaymentsPayload(payload: unknown, ipnSecret: string): string {
  const canonical = JSON.stringify(sortKeysDeep(payload));
  return crypto.createHmac('sha512', ipnSecret).update(canonical).digest('hex');
}

/** Constant-time verification of the `x-nowpayments-sig` header against the configured IPN secret. */
export function verifyNowPaymentsSignature(payload: unknown, signatureHeader: string | undefined): boolean {
  const secret = readIpnSecret();
  if (!secret || !signatureHeader) return false;
  const given = signatureHeader.trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(given)) return false;
  const expected = signNowPaymentsPayload(payload, secret).toLowerCase();
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

interface InvoiceDbRow {
  id: number;
  order_id: string;
  invoice_id: string | null;
  customer_id: number;
  amount_cents: number;
  usd_micros: number;
  pay_currency: string | null;
  sandbox: number;
  status: string;
  invoice_url: string | null;
  payment_id: string | null;
  created_at: string;
  updated_at: string;
}

function mapInvoice(row: InvoiceDbRow): CustomerInvoice {
  return {
    id: row.id,
    orderId: row.order_id,
    invoiceId: row.invoice_id,
    customerId: row.customer_id,
    amountCents: row.amount_cents,
    usdMicros: row.usd_micros,
    payCurrency: row.pay_currency,
    sandbox: row.sandbox === 1,
    status: row.status,
    invoiceUrl: row.invoice_url,
    paymentId: row.payment_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** List recent checkout invoices belonging to a single customer. */
export function listCustomerInvoices(customerId: number, limit = 20): CustomerInvoice[] {
  const rows = getDb().prepare(`
    SELECT id, order_id, invoice_id, customer_id, amount_cents, usd_micros,
           pay_currency, sandbox, status, invoice_url, payment_id, created_at, updated_at
    FROM customer_invoices
    WHERE customer_id = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(customerId, Math.min(Math.max(1, limit), 100)) as InvoiceDbRow[];
  return rows.map(mapInvoice);
}

/** Fetch a single customer-owned invoice by orderId. */
export function getCustomerInvoice(customerId: number, orderId: string): CustomerInvoice | null {
  const row = getDb().prepare(`
    SELECT id, order_id, invoice_id, customer_id, amount_cents, usd_micros,
           pay_currency, sandbox, status, invoice_url, payment_id, created_at, updated_at
    FROM customer_invoices
    WHERE customer_id = ? AND order_id = ?
  `).get(customerId, orderId) as InvoiceDbRow | undefined;
  return row ? mapInvoice(row) : null;
}

export interface CreateInvoiceInput {
  customerId: number;
  customerEmail: string;
  amountUsd: number;
  payCurrency?: string;
  portalBaseUrl?: string | null;
  publicBaseUrl?: string | null;
}

/**
 * Create a NOWPayments hosted checkout invoice (or a local sandbox checkout
 * when sandbox mode is active without external NOWPayments API credentials).
 */
export async function createNowPaymentsInvoice(input: CreateInvoiceInput): Promise<CustomerInvoice> {
  const cfg = nowpaymentsConfig();
  if (!cfg.enabled) {
    throw new NowPaymentsError(503, 'NOWPayments checkout is currently disabled on this gateway');
  }
  if (!Number.isFinite(input.amountUsd) || input.amountUsd < cfg.minUsd || input.amountUsd > cfg.maxUsd) {
    throw new NowPaymentsError(400, `Top-up amount must be between $${cfg.minUsd} and $${cfg.maxUsd}`);
  }

  const amountCents = Math.round(input.amountUsd * 100);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new NowPaymentsError(400, 'Invalid top-up amount');
  }
  const usdMicros = amountCents * MICROS_PER_CENT;
  const orderId = `xlg_${crypto.randomBytes(12).toString('hex')}`;
  const normalizedCurrency = input.payCurrency?.trim().toLowerCase() || null;

  const apiKey = readApiKey();
  const ipnSecret = readIpnSecret();

  // Production must never create an invoice without live credentials + IPN secret.
  if (!cfg.sandbox && (!apiKey || !ipnSecret)) {
    throw new NowPaymentsError(
      503,
      'NOWPayments production checkout requires NOWPAYMENTS_API_KEY and NOWPAYMENTS_IPN_SECRET',
    );
  }

  let invoiceId: string | null = null;
  let invoiceUrl: string | null = null;

  if (apiKey) {
    const apiBase = cfg.sandbox ? NOWPAYMENTS_SANDBOX_API : NOWPAYMENTS_PROD_API;
    const payload: Record<string, unknown> = {
      price_amount: Number((amountCents / 100).toFixed(2)),
      price_currency: 'usd',
      order_id: orderId,
      order_description: `Xlaunch Gateway credits for ${input.customerEmail}`,
    };
    if (normalizedCurrency) {
      payload.pay_currency = normalizedCurrency;
    }
    if (input.publicBaseUrl) {
      payload.ipn_callback_url = `${input.publicBaseUrl.replace(/\/+$/, '')}/webhooks/nowpayments`;
    }
    if (input.portalBaseUrl) {
      const base = input.portalBaseUrl.replace(/\/+$/, '');
      payload.success_url = `${base}?checkout=success&order=${encodeURIComponent(orderId)}`;
      payload.cancel_url = `${base}?checkout=cancelled&order=${encodeURIComponent(orderId)}`;
    }

    const res = await fetch(`${apiBase}/invoice`, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new NowPaymentsError(
        502,
        `NOWPayments rejected invoice creation (${res.status})${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
      );
    }

    const body = await res.json() as { id?: string | number; invoice_url?: string };
    if (!body.invoice_url) {
      throw new NowPaymentsError(502, 'NOWPayments returned an invoice without a checkout URL');
    }
    invoiceId = body.id !== undefined ? String(body.id) : null;
    invoiceUrl = body.invoice_url;
  } else {
    // Sandbox mode without an external NOWPayments key: emit a local sandbox
    // checkout marker so the operator can verify the end-to-end credit flow.
    invoiceId = `sandbox_${orderId}`;
    const base = input.portalBaseUrl ? input.portalBaseUrl.replace(/\/+$/, '') : '/portal';
    invoiceUrl = `${base}?sandbox_order=${encodeURIComponent(orderId)}`;
  }

  getDb().prepare(`
    INSERT INTO customer_invoices
      (order_id, invoice_id, customer_id, amount_cents, usd_micros, pay_currency, sandbox, status, invoice_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(
    orderId,
    invoiceId,
    input.customerId,
    amountCents,
    usdMicros,
    normalizedCurrency,
    cfg.sandbox ? 1 : 0,
    invoiceUrl,
  );

  const created = getCustomerInvoice(input.customerId, orderId);
  if (!created) throw new NowPaymentsError(500, 'Failed to persist invoice');
  return created;
}

export interface SettlementResult {
  applied: boolean;
  balanceMicros: number;
  invoice: CustomerInvoice;
}

/**
 * Atomically credit a customer's account for a settled NOWPayments invoice.
 * Idempotent on `(chain = 'nowpayments', tx_hash = paymentId)` and guarded
 * against already-finished invoices or sandbox/live mode mismatches.
 */
export function settleNowPaymentsOrder(params: {
  orderId: string;
  paymentId: string;
  payCurrency?: string | null;
  amountAtomic?: string | null;
  sandboxSimulation?: boolean;
}): SettlementResult {
  const db = getDb();
  const row = db.prepare(`
    SELECT id, order_id, invoice_id, customer_id, amount_cents, usd_micros,
           pay_currency, sandbox, status, invoice_url, payment_id, created_at, updated_at
    FROM customer_invoices
    WHERE order_id = ?
  `).get(params.orderId) as InvoiceDbRow | undefined;

  if (!row) {
    throw new NowPaymentsError(404, 'Invoice order not found');
  }
  if (params.sandboxSimulation && row.sandbox !== 1) {
    throw new NowPaymentsError(403, 'Cannot simulate settlement for a production invoice');
  }

  const asset = (params.payCurrency || row.pay_currency || 'USD').toUpperCase();
  const amountAtomic = params.amountAtomic ?? String(row.amount_cents);
  const reason = row.sandbox === 1
    ? `NOWPayments sandbox top-up (${asset})`
    : `NOWPayments crypto top-up (${asset})`;

  const apply = db.transaction((): { applied: boolean; balanceMicros: number } => {
    const info = db.prepare(`
      INSERT OR IGNORE INTO payments
        (customer_id, chain, tx_hash, from_address, asset, amount_atomic, usd_micros, status, block_time)
      VALUES (?, 'nowpayments', ?, ?, ?, ?, ?, 'credited', datetime('now'))
    `).run(
      row.customer_id,
      params.paymentId,
      `nowpayments:${row.order_id}`,
      asset,
      amountAtomic,
      row.usd_micros,
    );

    if (info.changes === 0) {
      return { applied: false, balanceMicros: balanceOf(row.customer_id) };
    }

    // Also guard against a second distinct paymentId trying to double-credit the same order.
    const invUpdate = db.prepare(`
      UPDATE customer_invoices
      SET status = 'finished',
          payment_id = ?,
          pay_currency = COALESCE(?, pay_currency),
          updated_at = datetime('now')
      WHERE id = ? AND status <> 'finished'
    `).run(params.paymentId, params.payCurrency ?? null, row.id);

    if (invUpdate.changes === 0) {
      db.prepare('DELETE FROM payments WHERE id = ?').run(Number(info.lastInsertRowid));
      return { applied: false, balanceMicros: balanceOf(row.customer_id) };
    }

    const balanceMicros = postLedger(row.customer_id, {
      kind: 'credit',
      usdMicros: row.usd_micros,
      reason,
      refId: Number(info.lastInsertRowid),
    });

    return { applied: true, balanceMicros };
  });

  const outcome = apply();
  const updated = getCustomerInvoice(row.customer_id, row.order_id)!;
  return { ...outcome, invoice: updated };
}

/** Update non-terminal invoice status from an IPN callback (waiting, confirming, failed, expired, etc.). */
export function updateNowPaymentsInvoiceStatus(params: {
  orderId: string;
  status: string;
  paymentId?: string | null;
  payCurrency?: string | null;
}): CustomerInvoice | null {
  const db = getDb();
  const row = db.prepare('SELECT id, customer_id, status FROM customer_invoices WHERE order_id = ?')
    .get(params.orderId) as { id: number; customer_id: number; status: string } | undefined;
  if (!row) return null;
  if (row.status === 'finished') {
    return getCustomerInvoice(row.customer_id, params.orderId);
  }
  db.prepare(`
    UPDATE customer_invoices
    SET status = ?,
        payment_id = COALESCE(?, payment_id),
        pay_currency = COALESCE(?, pay_currency),
        updated_at = datetime('now')
    WHERE id = ?
  `).run(params.status, params.paymentId ?? null, params.payCurrency ?? null, row.id);
  return getCustomerInvoice(row.customer_id, params.orderId);
}

/**
 * Simulate instant settlement for a sandbox invoice. Strictly refused unless
 * sandbox mode is currently enabled and the invoice belongs to the caller.
 */
export function simulateSandboxOrder(customerId: number, orderId: string): SettlementResult {
  const cfg = nowpaymentsConfig();
  if (!cfg.sandbox) {
    throw new NowPaymentsError(
      403,
      'Test payment simulation is only available when NOWPayments sandbox mode is enabled',
    );
  }
  const invoice = getCustomerInvoice(customerId, orderId);
  if (!invoice) {
    throw new NowPaymentsError(404, 'Invoice not found');
  }
  if (!invoice.sandbox) {
    throw new NowPaymentsError(403, 'Only sandbox invoices can be simulated');
  }
  return settleNowPaymentsOrder({
    orderId: invoice.orderId,
    paymentId: `sandbox_${invoice.orderId}`,
    payCurrency: invoice.payCurrency ?? 'USDCBASE',
    amountAtomic: String(invoice.amountCents),
    sandboxSimulation: true,
  });
}
