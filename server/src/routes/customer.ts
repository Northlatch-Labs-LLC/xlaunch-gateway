// The customer surface, mounted at /customer-api. Everything a buyer needs and
// nothing an operator has: sign up, sign in, register a paying wallet, read a
// balance and statement, and manage their own inference keys.
//
// This router is authenticated by a customer session, never by the admin
// session or the unified key. A customer can only ever see rows their own
// account owns, which is enforced in every query rather than at a wrapper, so
// no future handler can forget it.

import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { encrypt, decrypt, maskKey } from '../lib/crypto.js';
import {
  mintClientProfileKey,
  hashClientProfileKey,
  parseAllowedModels,
  serializeAllowedModels,
} from '../lib/system-prompt.js';
import {
  accountCapStatusFor,
  capStatusFor,
  normalizeCapPeriod,
} from '../services/client-profile-quota.js';
import { pricingMode } from '../services/pricing.js';
import {
  MIN_PASSWORD_LENGTH,
  completePasswordReset,
  createCustomer,
  createCustomerSession,
  createPasswordReset,
  deleteCustomerSession,
  issueEmailVerification,
  normalizeEmail,
  validateCustomerSession,
  verifyCustomer,
  verifyEmailToken,
  type CustomerSession,
} from '../services/customer-auth.js';
import { planFor } from '../services/customer-plan.js';
import {
  listHarnessAccess,
  mintHarnessAccess,
  revokeHarnessAccess,
  verifyHarnessAccess,
} from '../services/harness-access.js';
import {
  mailConfig,
  sendEvaluationLeadMail,
  sendHarnessAccessMail,
  sendPasswordResetMail,
  sendSignupMail,
  sendVerificationMail,
} from '../services/mailer.js';
import { createAdminRateLimiter } from '../middleware/rateLimit.js';
import {
  balanceOf,
  billingEnabled,
  isSafeAlertWebhookUrl,
  ledgerFor,
  suiUsdRate,
  usdPerMillionTokens,
} from '../services/billing.js';
import { paymentConfig, isBlockedWalletAddress } from '../services/payment-watcher.js';
import {
  createNowPaymentsInvoice,
  getCustomerInvoice,
  listCustomerInvoices,
  nowpaymentsConfig,
  NowPaymentsError,
  simulateSandboxOrder,
} from '../services/nowpayments.js';
import {
  createWalletChallenge,
  isValidWalletAddress,
  normalizeWalletAddress,
  verifyWalletOwnership,
} from '../services/wallet-verify.js';

export const customerRouter = Router();

/** A request that has passed the customer session gate. */
type CustomerRequest = Request & { customer?: CustomerSession };

const credentialsSchema = z.object({
  email: z.string().trim().email().max(200),
  password: z.string().min(MIN_PASSWORD_LENGTH).max(200),
});

const walletSchema = z.object({
  chain: z.enum(['sui', 'ethereum', 'base']),
  address: z.string().trim().min(10).max(120),
  // The challenge the wallet signed: the raw nonce from /wallets/challenge and
  // the wallet's signature over the message that challenge carried.
  challenge: z.string().min(1).max(200),
  signature: z.string().min(1).max(2000),
});

const walletChallengeSchema = z.object({
  chain: z.enum(['sui', 'ethereum', 'base']),
  address: z.string().trim().min(10).max(120),
});

const capPeriodSchema = z.enum(['day', 'month', 'total']);
const allowedModelsSchema = z.array(z.string().trim().min(1).max(120)).max(50).nullable();

const keySchema = z.object({
  name: z.string().trim().min(1).max(100),
  tokenCap: z.number().int().positive().max(1_000_000_000_000).nullable().optional(),
  capPeriod: capPeriodSchema.optional(),
  allowedModels: allowedModelsSchema.optional(),
});

const keyUpdateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  tokenCap: z.number().int().positive().max(1_000_000_000_000).nullable().optional(),
  capPeriod: capPeriodSchema.optional(),
  allowedModels: allowedModelsSchema.optional(),
});

const budgetUpdateSchema = z.object({
  accountTokenCap: z.number().int().positive().max(1_000_000_000_000).nullable().optional(),
  accountCapPeriod: capPeriodSchema.optional(),
  lowBalanceAlertMicros: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  alertWebhookUrl: z.string().trim().max(500).nullable().optional(),
});

const checkoutSchema = z.object({
  amountUsd: z.number().finite().positive().max(1_000_000),
  payCurrency: z.string().trim().regex(/^[a-z0-9]{2,20}$/i).optional(),
});

/**
 * Require a signed-in customer.
 * @param req - the incoming request.
 * @param res - the response to refuse on.
 * @param next - the next handler.
 */
function requireCustomer(req: Request, res: Response, next: NextFunction): void {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '')
    ?? (req.headers['x-customer-token'] as string | undefined);
  const customer = validateCustomerSession(token);
  if (!customer) {
    res.status(401).json({ error: { message: 'Sign in required', type: 'authentication_error' } });
    return;
  }
  (req as CustomerRequest).customer = customer;
  next();
}

/**
 * The signed-in customer of a gated request.
 * @param req - a request that passed requireCustomer.
 * @returns the customer.
 */
function current(req: Request): CustomerSession {
  return (req as CustomerRequest).customer as CustomerSession;
}

/**
 * Validate and normalize a wallet address strictly for its chain.
 * @param chain - the chain as supplied.
 * @param address - the address as supplied.
 * @returns the stored form, or null when the address is not valid for the chain.
 */
function validStoredAddress(chain: string, address: string): string | null {
  // Strict per-chain shapes live in one place (wallet-verify), so the routes
  // and the payment watcher can never drift apart: a 40-hex EVM address is
  // rejected under chain 'sui' rather than zero-padded into an address that
  // belongs to nobody.
  if (!isValidWalletAddress(chain, address)) return null;
  return normalizeWalletAddress(chain, address);
}

customerRouter.post('/signup', (req: Request, res: Response) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: `A valid email and a password of at least ${String(MIN_PASSWORD_LENGTH)} characters are required` } });
    return;
  }
  /*
    Signup is fail-closed on mail. The emailed verification link IS the way an
    account becomes useful — wallets and API keys wait for it, and so does the
    password-reset flow — so a gateway that cannot send mail must not quietly
    create an account that opens nothing. Whether a transport is configured is
    exactly the check the mailer itself makes, asked BEFORE any row is created;
    a half-configured transport (e.g. SMTP_PORT set but nonsense) counts as
    unconfigured rather than crashing the route.
  */
  const origin = portalOrigin();
  let mailReady = true;
  try {
    mailReady = mailConfig() !== null;
  } catch {
    mailReady = false;
  }
  if (origin === null || !mailReady) {
    res.status(503).json({ error: { message: 'signup temporarily unavailable' } });
    return;
  }
  try {
    const customer = createCustomer(parsed.data.email, parsed.data.password);
    // The address has to prove itself before wallets or API keys move, and the
    // proof rides the welcome mail as a path-form link. Mail stays
    // fire-and-forget at the send step — a slow SMTP host must not hold the
    // response — but the account that was just created is unverified, and the
    // response carries no session: the client signs in after following the
    // link, exactly as the shape below says.
    const issued = issueEmailVerification(customer.id);
    const verifyUrl = issued.ok
      ? `${origin}/verify-email/${issued.verification.token}`
      : null;
    const access = mintHarnessAccess(customer.id);
    const harnessOriginUrl = harnessOrigin();
    const harnessAccessUrl = harnessOriginUrl === null
      ? undefined
      : `${harnessOriginUrl}/auth/access/${access.token}`;
    if (verifyUrl !== null) {
      void sendSignupMail(customer.email, verifyUrl, harnessAccessUrl ?? null).catch(() => undefined);
    }
    res.status(201).json({ email: customer.email, verificationRequired: true });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'email_taken') {
      // The duplicate answer carries the SAME body as the success answer: an
      // endpoint that distinguishes them is a way to ask this gateway which of
      // a list of addresses has an account here. The account that does own the
      // address gets the verification mail via the password-reset flow, which
      // already handles exactly this.
      res.status(202).json({ email: normalizeEmail(parsed.data.email), verificationRequired: true });
      return;
    }
    throw error;
  }
});

// ── Brute-force throttle ──────────────────────────────────────────────────
// The admin surface's per-account limiter (routes/auth.ts), ported to the
// customer login and keyed on email+IP, so one host spraying many addresses
// still locks and one address's typos do not follow its owner across networks.
// In-memory and bounded for the same reasons the admin one is; a lockout is
// never evicted mid-lock.
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const MAX_TRACKED_LOGIN_KEYS = 1000;
const loginAttempts = new Map<string, { count: number; lockedUntil: number }>();

function loginKey(email: string, req: Request): string {
  // req.ip honours TRUST_PROXY when the deployment sets it; the raw socket
  // peer is the fallback. Same derivation the /v1 rate limiter uses.
  const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
  return `${normalizeEmail(email)}|${ip}`;
}

function isLoginLocked(key: string): boolean {
  const a = loginAttempts.get(key);
  return !!a && a.lockedUntil > Date.now();
}

function recordLoginFailure(key: string): void {
  const a = loginAttempts.get(key) ?? { count: 0, lockedUntil: 0 };
  a.count++;
  if (a.count >= MAX_LOGIN_ATTEMPTS) {
    a.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
    a.count = 0;
  }
  loginAttempts.delete(key);
  loginAttempts.set(key, a);
  if (loginAttempts.size > MAX_TRACKED_LOGIN_KEYS) {
    const oldest = loginAttempts.keys().next().value;
    if (oldest !== undefined) {
      const entry = loginAttempts.get(oldest);
      loginAttempts.delete(oldest);
      // Never evict an entry that is actively locked out.
      if (entry && entry.lockedUntil > Date.now()) loginAttempts.set(oldest, entry);
    }
  }
}

function clearLoginFailures(key: string): void {
  loginAttempts.delete(key);
}

customerRouter.post('/login', (req: Request, res: Response) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Email and password are required' } });
    return;
  }
  const key = loginKey(parsed.data.email, req);
  const customer = verifyCustomer(parsed.data.email, parsed.data.password);
  if (!customer || isLoginLocked(key)) {
    // The answer is word-for-word the wrong-password answer whether the pair
    // was wrong, the account is locked, or both — lock state must not be an
    // oracle, and even a correct password waits out the lock. Only a genuine
    // wrong pair counts toward the next lock.
    if (!customer) recordLoginFailure(key);
    res.status(401).json({ error: { message: 'Invalid email or password' } });
    return;
  }
  clearLoginFailures(key);
  res.json({ token: createCustomerSession(customer.id), email: customer.email });
});

// Email verification. An unverified customer can sign in — the session is how
// the portal shows them a banner and a resend button — but wallets and API
// keys wait for the verified mark. The link is path-form, the token is stored
// hashed, and the resend cooldown is 60 seconds per account, server-side.
customerRouter.post(
  '/email-verification/resend',
  createAdminRateLimiter(20),
  requireCustomer,
  async (req: Request, res: Response) => {
    const customer = current(req);
    if (customer.emailVerified) {
      res.json({ verified: true, sent: false });
      return;
    }
    const origin = portalOrigin();
    if (origin === null) {
      res.status(503).json({ error: { message: 'The portal is not configured for emailed verification links yet' } });
      return;
    }
    const issued = issueEmailVerification(customer.id);
    if (!issued.ok) {
      const retryAfter = Math.max(1, Math.ceil(issued.retryInMs / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          message: `A verification mail was just sent. Try again in ${String(retryAfter)} seconds.`,
          type: 'rate_limit_error',
        },
      });
      return;
    }
    const mail = await sendVerificationMail(
      customer.email,
      `${origin}/verify-email/${issued.verification.token}`,
    );
    res.json({ verified: false, sent: mail.sent, reason: mail.sent ? undefined : mail.reason });
  },
);

// The mailed verification link lands here. Expired and already-used are told
// apart on purpose: both are dead ends, but only one is worth asking for a new
// link over. Nothing in the answer reveals anything beyond the token itself.
customerRouter.get('/verify-email/:token', (req: Request, res: Response) => {
  const token = String(req.params.token ?? '');
  const outcome = token.length === 0 || token.length > 200
    ? { ok: false as const, failure: 'invalid' as const }
    : verifyEmailToken(token);
  if (!outcome.ok) {
    const said = {
      invalid: 'This verification link is not valid. Ask for a new one from your account.',
      expired: 'This verification link has expired. Ask for a new one from your account.',
      used: 'This verification link has already been used. Your email is verified.',
    }[outcome.failure];
    res.status(410).json({ error: { message: said } });
    return;
  }
  res.json({ ok: true, email: outcome.customer.email });
});

// A forgotten password, without an operator on the server.
//
// Both routes answer the same way whether or not the address is registered.
// An endpoint that distinguishes them is a way to ask this gateway which of a
// list of addresses has an account here. The reset link is mailed, never
// returned: a token handed to whoever asks would let anyone reset any
// account's password, and the response must carry nothing that differs
// between a registered and an unregistered address.
customerRouter.post(
  '/password-reset',
  createAdminRateLimiter(20),
  async (req: Request, res: Response) => {
    const parsed = z.object({ email: z.string().trim().email().max(200) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { message: 'A valid email is required' } });
      return;
    }
    const reset = createPasswordReset(parsed.data.email);
    if (reset !== null) {
      const origin = portalOrigin();
      if (origin !== null) {
        // A failed send must not change the answer: the person is told a mail
        // may have gone out either way, and the reason only reaches the logs.
        await sendPasswordResetMail(
          parsed.data.email,
          `${origin}/reset-password/${reset.token}`,
        ).catch(() => undefined);
      }
    }
    res.json({
      success: true,
      message: 'If that address has an account, a reset link has been mailed to it.',
    });
  },
);

customerRouter.post('/password-reset/complete', (req: Request, res: Response) => {
  const parsed = z.object({
    token: z.string().min(1).max(200),
    password: z.string().min(MIN_PASSWORD_LENGTH).max(200),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: { message: `A reset token and a password of at least ${String(MIN_PASSWORD_LENGTH)} characters are required` },
    });
    return;
  }
  const outcome = completePasswordReset(parsed.data.token, parsed.data.password);
  if (!outcome.ok) {
    // Expired and already-used are told apart on purpose: both are dead ends,
    // but only one is worth asking for a new link over, and neither reveals
    // whether an address is registered.
    const said = {
      invalid: 'That reset link is not valid.',
      expired: 'That reset link has expired. Ask for a new one.',
      used: 'That reset link has already been used. Ask for a new one.',
      too_short: `A password of at least ${String(MIN_PASSWORD_LENGTH)} characters is required`,
    }[outcome.failure];
    res.status(outcome.failure === 'too_short' ? 400 : 410).json({ error: { message: said } });
    return;
  }
  // Signed straight in: the person just proved they hold the address, and
  // every older session was ended by the reset itself.
  res.json({ token: createCustomerSession(outcome.customer.id), email: outcome.customer.email });
});

customerRouter.post('/logout', (req: Request, res: Response) => {
  deleteCustomerSession(req.headers.authorization?.replace(/^Bearer\s+/i, ''));
  res.json({ success: true });
});

customerRouter.get('/me', requireCustomer, (req: Request, res: Response) => {
  const customer = current(req);
  const config = paymentConfig();
  const np = nowpaymentsConfig();
  const currentSuiRate = suiUsdRate();
  const prefs = getDb().prepare(`
    SELECT account_cap_period, low_balance_alert_micros, alert_webhook_url
    FROM customers WHERE id = ?
  `).get(customer.id) as {
    account_cap_period: string | null;
    low_balance_alert_micros: number | null;
    alert_webhook_url: string | null;
  } | undefined;
  const accountCap = accountCapStatusFor(customer.id) ?? {
    cap: null,
    period: normalizeCapPeriod(prefs?.account_cap_period),
    periodStart: null,
    used: 0,
    requests: 0,
    remaining: null,
    exceeded: false,
  };
  res.json({
    email: customer.email,
    emailVerified: customer.emailVerified,
    balanceMicros: balanceOf(customer.id),
    billingEnabled: billingEnabled(),
    pricingMode: pricingMode(),
    usdPerMillionTokens: usdPerMillionTokens(),
    suiUsdRate: currentSuiRate,
    // The plan in force, or null for pay as you go. Null is a real answer, not
    // a missing one: an account that never subscribed holds no plan.
    plan: planFor(customer.id),
    accountCap,
    lowBalanceAlertMicros: prefs?.low_balance_alert_micros ?? null,
    alertWebhookUrl: prefs?.alert_webhook_url ?? null,
    // Where to send funds, so the portal never hardcodes an address.
    // Omit treasury.sui while suiUsdRate <= 0 so customers cannot deposit SUI
    // that would silently credit $0.00.
    treasury: {
      sui: currentSuiRate > 0 ? config.suiTreasury : null,
      evmChain: config.evmChain,
      evm: config.evmTreasury,
    },
    nowpayments: {
      enabled: np.enabled,
      sandbox: np.sandbox,
      apiConfigured: np.apiKeySet && np.ipnSecretSet,
      minUsd: np.minUsd,
      maxUsd: np.maxUsd,
    },
  });
});

customerRouter.patch('/budget', requireCustomer, (req: Request, res: Response) => {
  const customer = current(req);
  if (!customer.emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before changing budget settings' } });
    return;
  }
  const parsed = budgetUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid budget settings' } });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`
    SELECT account_token_cap, account_cap_period, low_balance_alert_micros, alert_webhook_url
    FROM customers WHERE id = ?
  `).get(customer.id) as {
    account_token_cap: number | null;
    account_cap_period: string | null;
    low_balance_alert_micros: number | null;
    alert_webhook_url: string | null;
  } | undefined;
  if (!existing) {
    res.status(404).json({ error: { message: 'Customer not found' } });
    return;
  }

  let nextWebhook = existing.alert_webhook_url;
  if (parsed.data.alertWebhookUrl !== undefined) {
    const raw = parsed.data.alertWebhookUrl?.trim() ?? '';
    if (raw === '') {
      nextWebhook = null;
    } else if (!isSafeAlertWebhookUrl(raw)) {
      res.status(400).json({ error: { message: 'Alert webhook URL must be a public https:// endpoint' } });
      return;
    } else {
      nextWebhook = raw;
    }
  }

  const nextAlertMicros = parsed.data.lowBalanceAlertMicros === undefined
    ? existing.low_balance_alert_micros
    : (parsed.data.lowBalanceAlertMicros === null || parsed.data.lowBalanceAlertMicros === 0
      ? null
      : parsed.data.lowBalanceAlertMicros);
  const nextCap = parsed.data.accountTokenCap === undefined
    ? existing.account_token_cap
    : parsed.data.accountTokenCap;
  const nextPeriod = parsed.data.accountCapPeriod ?? normalizeCapPeriod(existing.account_cap_period);

  db.prepare(`
    UPDATE customers
    SET account_token_cap = ?, account_cap_period = ?, low_balance_alert_micros = ?, alert_webhook_url = ?
    WHERE id = ?
  `).run(nextCap, nextPeriod, nextAlertMicros, nextWebhook, customer.id);

  res.json({
    accountCap: accountCapStatusFor(customer.id) ?? {
      cap: null,
      period: nextPeriod,
      periodStart: null,
      used: 0,
      requests: 0,
      remaining: null,
      exceeded: false,
    },
    lowBalanceAlertMicros: nextAlertMicros,
    alertWebhookUrl: nextWebhook,
  });
});

customerRouter.get('/invoices', requireCustomer, (req: Request, res: Response) => {
  res.json(listCustomerInvoices(current(req).id, 20));
});

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

customerRouter.get('/invoices/:orderId/receipt', requireCustomer, (req: Request, res: Response) => {
  const customer = current(req);
  const orderId = String(req.params.orderId ?? '').trim();
  if (!orderId || orderId.length > 128) {
    res.status(400).json({ error: { message: 'Invalid order id' } });
    return;
  }
  const invoice = getCustomerInvoice(customer.id, orderId);
  if (!invoice) {
    res.status(404).json({ error: { message: 'Invoice not found' } });
    return;
  }
  const receipt = {
    receiptNumber: invoice.orderId,
    invoiceId: invoice.invoiceId,
    paymentId: invoice.paymentId,
    customerEmail: customer.email,
    status: invoice.status,
    sandbox: invoice.sandbox,
    amountUsd: (invoice.amountCents / 100).toFixed(2),
    usdMicros: invoice.usdMicros,
    payCurrency: invoice.payCurrency,
    createdAt: invoice.createdAt,
    updatedAt: invoice.updatedAt,
    issuer: 'Northlatch Labs LLC · Xlaunch Gateway',
    paymentProcessor: 'NOWPayments',
  };
  const wantsHtml = String(req.query.format ?? '').toLowerCase() === 'html'
    || (req.query.format === undefined && req.accepts(['json', 'html']) === 'html');
  if (wantsHtml) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Receipt ${escapeHtml(receipt.receiptNumber)}</title><style>body{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;max-width:680px;margin:40px auto;padding:24px;color:#111;line-height:1.5}h1{font-size:1.25rem;margin:0 0 8px}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{text-align:left;padding:8px 0;border-bottom:1px solid #ddd}th{color:#555;font-weight:500;width:40%}.meta{color:#555;font-size:.875rem}</style></head><body><h1>Xlaunch Gateway — Payment Receipt</h1><p class="meta">${escapeHtml(receipt.issuer)}${receipt.sandbox ? ' (SANDBOX TEST RECEIPT)' : ''}</p><table><tr><th>Receipt / Order ID</th><td>${escapeHtml(receipt.receiptNumber)}</td></tr><tr><th>Account Email</th><td>${escapeHtml(receipt.customerEmail)}</td></tr><tr><th>Amount</th><td>$${escapeHtml(receipt.amountUsd)} USD</td></tr><tr><th>Status</th><td>${escapeHtml(receipt.status)}</td></tr><tr><th>Processor</th><td>${escapeHtml(receipt.paymentProcessor)}${receipt.payCurrency ? ` (${escapeHtml(receipt.payCurrency.toUpperCase())})` : ''}</td></tr><tr><th>Invoice ID</th><td>${escapeHtml(receipt.invoiceId ?? '—')}</td></tr><tr><th>Payment ID</th><td>${escapeHtml(receipt.paymentId ?? '—')}</td></tr><tr><th>Created</th><td>${escapeHtml(receipt.createdAt)}</td></tr><tr><th>Updated</th><td>${escapeHtml(receipt.updatedAt)}</td></tr></table></body></html>`);
    return;
  }
  res.json(receipt);
});

customerRouter.post('/checkout', requireCustomer, async (req: Request, res: Response) => {
  const customer = current(req);
  if (!customer.emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before purchasing credits' } });
    return;
  }
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Enter a valid USD amount' } });
    return;
  }
  const publicBase = process.env.PUBLIC_URL?.trim() || null;
  const portalBase = portalOrigin() ?? (publicBase ? `${publicBase.replace(/\/+$/, '')}/portal` : null);
  try {
    const invoice = await createNowPaymentsInvoice({
      customerId: customer.id,
      customerEmail: customer.email,
      amountUsd: parsed.data.amountUsd,
      payCurrency: parsed.data.payCurrency,
      portalBaseUrl: portalBase,
      publicBaseUrl: publicBase,
    });
    res.status(201).json(invoice);
  } catch (err) {
    if (err instanceof NowPaymentsError) {
      res.status(err.status).json({ error: { message: err.message } });
      return;
    }
    throw err;
  }
});

customerRouter.post('/checkout/:orderId/simulate', requireCustomer, (req: Request, res: Response) => {
  const customer = current(req);
  if (!customer.emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before testing checkout' } });
    return;
  }
  const orderId = String(req.params.orderId ?? '').trim();
  if (!orderId || orderId.length > 128) {
    res.status(400).json({ error: { message: 'Invalid order id' } });
    return;
  }
  try {
    const result = simulateSandboxOrder(customer.id, orderId);
    res.json(result);
  } catch (err) {
    if (err instanceof NowPaymentsError) {
      res.status(err.status).json({ error: { message: err.message } });
      return;
    }
    throw err;
  }
});

customerRouter.get('/wallets', requireCustomer, (req: Request, res: Response) => {
  const rows = getDb().prepare(
    'SELECT id, chain, address, created_at FROM customer_wallets WHERE customer_id = ? ORDER BY id',
  ).all(current(req).id) as { id: number; chain: string; address: string; created_at: string }[];
  res.json(rows.map(row => ({ id: row.id, chain: row.chain, address: row.address, createdAt: row.created_at })));
});

// Proving a wallet is yours is a two-step exchange, like email verification:
// ask for a one-time challenge bound to your account, your chain and the exact
// address, sign the message it carries with the wallet's own key, and attach
// with both. The nonce is single-use and dies in ten minutes.
customerRouter.post('/wallets/challenge', requireCustomer, (req: Request, res: Response) => {
  if (!current(req).emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before registering a wallet' } });
    return;
  }
  const parsed = walletChallengeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'A chain and a wallet address are required' } });
    return;
  }
  const address = validStoredAddress(parsed.data.chain, parsed.data.address);
  if (address === null) {
    res.status(400).json({ error: { message: `That is not a valid ${parsed.data.chain} address` } });
    return;
  }
  if (isBlockedWalletAddress(address)) {
    res.status(403).json({ error: { message: 'This wallet address is not accepted by this gateway' } });
    return;
  }
  const challenge = createWalletChallenge(current(req).id, parsed.data.chain, address);
  res.json({ nonce: challenge.nonce, message: challenge.message, expiresAtMs: challenge.expiresAtMs });
});

customerRouter.post('/wallets', requireCustomer, async (req: Request, res: Response) => {
  // Money moves against wallets, so an unverified address — which is only a
  // string someone typed at signup — cannot register one.
  if (!current(req).emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before registering a wallet' } });
    return;
  }
  const parsed = walletSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'A chain, a wallet address, a challenge and a signature are required' } });
    return;
  }
  const address = validStoredAddress(parsed.data.chain, parsed.data.address);
  if (address === null) {
    res.status(400).json({ error: { message: `That is not a valid ${parsed.data.chain} address` } });
    return;
  }
  // An address on the blocklist — the operator's refuse-list, or the treasury
  // itself — never attaches, however well it signs.
  if (isBlockedWalletAddress(address)) {
    res.status(403).json({ error: { message: 'This wallet address is not accepted by this gateway' } });
    return;
  }
  const verified = await verifyWalletOwnership(
    current(req).id,
    parsed.data.chain,
    address,
    parsed.data.challenge,
    parsed.data.signature,
  );
  if (!verified.ok) {
    // Both refusals read the same: an expired, reused, or mismatched challenge
    // and a wrong signature all get "start the challenge again", and the
    // challenge itself is burned either way.
    res.status(400).json({
      error: {
        message: verified.failure === 'invalid_challenge'
          ? 'This wallet challenge is not valid or has expired. Ask for a new one and sign again.'
          : 'The wallet signature did not verify. Sign the exact challenge message with the wallet\'s own key and try again.',
      },
    });
    return;
  }
  try {
    const info = getDb().prepare(
      'INSERT INTO customer_wallets (customer_id, chain, address) VALUES (?, ?, ?)',
    ).run(current(req).id, parsed.data.chain, address);
    res.status(201).json({ id: Number(info.lastInsertRowid), chain: parsed.data.chain, address });
  } catch {
    // The UNIQUE (chain, address) index is what stops one wallet funding two
    // accounts; the refusal says so without naming the other account.
    res.status(409).json({ error: { message: 'That wallet address is already registered' } });
  }
});

customerRouter.delete('/wallets/:id', requireCustomer, (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid wallet id' } });
    return;
  }
  const info = getDb().prepare('DELETE FROM customer_wallets WHERE id = ? AND customer_id = ?')
    .run(id, current(req).id);
  if (info.changes === 0) {
    res.status(404).json({ error: { message: 'Wallet not found' } });
    return;
  }
  res.json({ success: true });
});

function csvField(value: string | number): string {
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

customerRouter.get('/ledger', requireCustomer, (req: Request, res: Response) => {
  const customer = current(req);
  res.json({ balanceMicros: balanceOf(customer.id), entries: ledgerFor(customer.id, 200) });
});

customerRouter.get('/ledger.csv', requireCustomer, (req: Request, res: Response) => {
  const customer = current(req);
  const entries = ledgerFor(customer.id, 5000);
  const lines = ['id,created_at,kind,reason,input_tokens,output_tokens,usd_micros,signed_usd'];
  for (const e of entries) {
    const signedMicros = e.kind === 'credit' ? e.usdMicros : -e.usdMicros;
    const signedUsd = (signedMicros / 1_000_000).toFixed(6);
    lines.push([
      csvField(e.id),
      csvField(e.createdAt),
      csvField(e.kind),
      csvField(e.reason),
      csvField(e.inputTokens),
      csvField(e.outputTokens),
      csvField(e.usdMicros),
      csvField(signedUsd),
    ].join(','));
  }
  const day = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="xlaunch-ledger-${day}.csv"`);
  res.send(`${lines.join('\n')}\n`);
});

customerRouter.get('/payments', requireCustomer, (req: Request, res: Response) => {
  const rows = getDb().prepare(`
    SELECT id, chain, tx_hash, asset, amount_atomic, usd_micros, status, block_time, seen_at
    FROM payments WHERE customer_id = ? ORDER BY id DESC LIMIT 100
  `).all(current(req).id) as Record<string, unknown>[];
  res.json(rows.map(row => ({
    id: row.id,
    chain: row.chain,
    txHash: row.tx_hash,
    asset: row.asset,
    amountAtomic: row.amount_atomic,
    usdMicros: row.usd_micros,
    status: row.status,
    blockTime: row.block_time,
    seenAt: row.seen_at,
  })));
});

interface CustomerKeyRow {
  id: number;
  name: string;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
  enabled: number;
  token_cap: number | null;
  cap_period: string | null;
  allowed_models: string | null;
  created_at: string;
}

function customerKeySummary(row: CustomerKeyRow) {
  let masked = '[unavailable]';
  try {
    masked = maskKey(decrypt(row.encrypted_key, row.iv, row.auth_tag));
  } catch {
    // A key encrypted under a rotated ENCRYPTION_KEY still authenticates —
    // auth reads the hash — so the row stays usable without its masked form.
  }
  const status = capStatusFor(row.id);
  return {
    id: row.id,
    name: row.name,
    maskedKey: masked,
    enabled: row.enabled === 1,
    tokenCap: row.token_cap,
    capPeriod: normalizeCapPeriod(row.cap_period),
    allowedModels: parseAllowedModels(row.allowed_models),
    usage: {
      used: status?.used ?? 0,
      requests: status?.requests ?? 0,
      remaining: status?.remaining ?? null,
      periodStart: status?.periodStart ?? null,
      exceeded: status?.exceeded ?? false,
    },
    createdAt: row.created_at,
  };
}

customerRouter.get('/keys', requireCustomer, (req: Request, res: Response) => {
  const rows = getDb().prepare(`
    SELECT id, name, encrypted_key, iv, auth_tag, enabled, token_cap, cap_period, allowed_models, created_at
    FROM client_profiles WHERE customer_id = ? ORDER BY id
  `).all(current(req).id) as CustomerKeyRow[];
  res.json(rows.map(customerKeySummary));
});

customerRouter.post('/keys', requireCustomer, (req: Request, res: Response) => {
  // A key is a credential: it leaves with whoever asks, so it waits for a
  // verified address the same way a wallet does.
  if (!current(req).emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before creating an API key' } });
    return;
  }
  const parsed = keySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'A key name is required' } });
    return;
  }
  const key = mintClientProfileKey();
  const { encrypted, iv, authTag } = encrypt(key);
  const capPeriod = parsed.data.capPeriod ?? 'month';
  const tokenCap = parsed.data.tokenCap ?? null;
  const allowedModels = serializeAllowedModels(parsed.data.allowedModels);
  const info = getDb().prepare(`
    INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, system_prompt, token_cap, cap_period, allowed_models, customer_id)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
  `).run(
    parsed.data.name,
    hashClientProfileKey(key),
    encrypted,
    iv,
    authTag,
    tokenCap,
    capPeriod,
    allowedModels,
    current(req).id,
  );
  const row = getDb().prepare(`
    SELECT id, name, encrypted_key, iv, auth_tag, enabled, token_cap, cap_period, allowed_models, created_at
    FROM client_profiles WHERE id = ?
  `).get(Number(info.lastInsertRowid)) as CustomerKeyRow;
  // The only time the full key leaves the server.
  res.status(201).json({ ...customerKeySummary(row), key });
});

customerRouter.patch('/keys/:id', requireCustomer, (req: Request, res: Response) => {
  if (!current(req).emailVerified) {
    res.status(403).json({ error: { message: 'Verify your email before updating an API key' } });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid key id' } });
    return;
  }
  const parsed = keyUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid key update' } });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`
    SELECT id, name, encrypted_key, iv, auth_tag, enabled, token_cap, cap_period, allowed_models, created_at
    FROM client_profiles WHERE id = ? AND customer_id = ?
  `).get(id, current(req).id) as CustomerKeyRow | undefined;
  if (!existing) {
    res.status(404).json({ error: { message: 'Key not found' } });
    return;
  }
  const nextAllowedModels = parsed.data.allowedModels === undefined
    ? existing.allowed_models
    : serializeAllowedModels(parsed.data.allowedModels);
  db.prepare(`
    UPDATE client_profiles
    SET name = ?, enabled = ?, token_cap = ?, cap_period = ?, allowed_models = ?, updated_at = datetime('now')
    WHERE id = ? AND customer_id = ?
  `).run(
    parsed.data.name ?? existing.name,
    parsed.data.enabled === undefined ? existing.enabled : (parsed.data.enabled ? 1 : 0),
    parsed.data.tokenCap === undefined ? existing.token_cap : parsed.data.tokenCap,
    parsed.data.capPeriod ?? normalizeCapPeriod(existing.cap_period),
    nextAllowedModels,
    id,
    current(req).id,
  );
  const updated = db.prepare(`
    SELECT id, name, encrypted_key, iv, auth_tag, enabled, token_cap, cap_period, allowed_models, created_at
    FROM client_profiles WHERE id = ?
  `).get(id) as CustomerKeyRow;
  res.json(customerKeySummary(updated));
});

customerRouter.delete('/keys/:id', requireCustomer, (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid key id' } });
    return;
  }
  const db = getDb();
  const owned = db.prepare('SELECT 1 FROM client_profiles WHERE id = ? AND customer_id = ?')
    .get(id, current(req).id);
  if (!owned) {
    res.status(404).json({ error: { message: 'Key not found' } });
    return;
  }
  db.prepare('DELETE FROM client_profile_usage WHERE profile_id = ?').run(id);
  db.prepare('DELETE FROM client_profiles WHERE id = ?').run(id);
  res.json({ success: true });
});

// ------------------------------------------------------------------ harness
//
// Access to the hosted harness rides the account, not a terminal: the site's
// account page mints a token and opens the harness with it, a welcome email
// carries the same kind of link, and the harness itself asks this gateway to
// verify whatever token a browser brings. The gateway stays the one identity
// authority; the harness learns only the account's address.

/** Where the hosted harness lives, for building access URLs. Optional: a
 *  surface that knows its own address composes the URL itself. */
function harnessOrigin(): string | null {
  const raw = process.env.XLAUNCH_HARNESS_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** Where the customer portal lives, for building mailed account-action links
 *  (verify the address, reset the password). Links are path-form —
 *  `/verify-email/<token>`, `/reset-password/<token>` — so no mail client can
 *  truncate a query string off the credential. Optional: without it no mailed
 *  link can be built, and each endpoint says so honestly rather than mailing a
 *  link to nowhere. */
function portalOrigin(): string | null {
  const raw = process.env.XLAUNCH_PORTAL_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

// An account holds at most a handful of live harness tokens (the cap lives in
// the service), and can see and revoke each one — minting never revokes an
// older token on its own: that is the holder's explicit act.
customerRouter.post('/harness-access', requireCustomer, (req: Request, res: Response) => {
  let access;
  try {
    access = mintHarnessAccess(current(req).id);
  } catch (error) {
    if ((error as { code?: string }).code === 'harness_token_limit') {
      res.status(409).json({ error: { message: 'harness token limit reached' } });
      return;
    }
    throw error;
  }
  const origin = harnessOrigin();
  res.json({
    token: access.token,
    expiresAtMs: access.expiresAtMs,
    url: origin === null ? undefined : `${origin}/auth/access/${access.token}`,
  });
});

customerRouter.get('/harness-access', requireCustomer, (req: Request, res: Response) => {
  res.json(listHarnessAccess(current(req).id));
});

customerRouter.delete('/harness-access/:id', requireCustomer, (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid access token id' } });
    return;
  }
  // The customer_id in the WHERE is the whole gate: another account's token
  // id is indistinguishable from a nonexistent one.
  if (!revokeHarnessAccess(current(req).id, id)) {
    res.status(404).json({ error: { message: 'Access token not found' } });
    return;
  }
  res.json({ success: true });
});

customerRouter.post('/harness-access/email', requireCustomer, async (req: Request, res: Response) => {
  const customer = current(req);
  let access;
  try {
    access = mintHarnessAccess(customer.id);
  } catch (error) {
    if ((error as { code?: string }).code === 'harness_token_limit') {
      res.status(409).json({ error: { message: 'harness token limit reached' } });
      return;
    }
    throw error;
  }
  const origin = harnessOrigin();
  if (origin === null) {
    res.status(503).json({ error: { message: 'The hosted harness is not connected to this gateway yet' } });
    return;
  }
  const url = `${origin}/auth/access/${access.token}`;
  const mail = await sendHarnessAccessMail(customer.email, url);
  res.json({ sent: mail.sent, reason: mail.sent === true ? undefined : mail.reason, url });
});

customerRouter.post('/harness-verify', (req: Request, res: Response) => {
  const parsed = z.object({ token: z.string().min(1).max(200) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(401).json({ ok: false, error: { message: 'A valid access token is required' } });
    return;
  }
  const account = verifyHarnessAccess(parsed.data.token);
  if (account === null) {
    // The same answer for unknown, expired, and disabled: a stranger probing
    // tokens learns nothing about which of the three they hit.
    res.status(401).json({ ok: false, error: { message: 'This access link is not valid. Open harness access again from your account.' } });
    return;
  }
  // Nothing but "this token is live". The harness holds no account store and
  // needs no address; the account's email rides no unauthenticated endpoint.
  res.json({ ok: true });
});

// Public read-only catalog summary for marketing & customer discovery pages.
// Never exposes internal key ids, custom endpoints, or credentials.
customerRouter.get('/catalog', (_req: Request, res: Response) => {
  const rows = getDb().prepare(`
    SELECT model_id, display_name, platform, context_window, supports_tools, supports_vision
    FROM models
    WHERE enabled = 1 AND platform != 'custom'
    ORDER BY intelligence_rank ASC, speed_rank ASC, id ASC
    LIMIT 500
  `).all() as {
    model_id: string;
    display_name: string;
    platform: string;
    context_window: number | null;
    supports_tools: number;
    supports_vision: number;
  }[];
  const providers = new Set(rows.map(r => r.platform));
  res.json({
    totalModels: rows.length,
    totalProviders: providers.size,
    models: rows.map(r => ({
      id: r.model_id,
      displayName: r.display_name,
      platform: r.platform,
      contextWindow: r.context_window,
      supportsTools: r.supports_tools === 1,
      supportsVision: r.supports_vision === 1,
    })),
  });
});

// ------------------------------------------------ enterprise evaluation leads

const evaluationLeadSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email: z.string().trim().email('Enter a valid work email').max(200),
  company: z.string().trim().min(1, 'Company is required').max(160),
  workload: z.string().trim().min(10, 'Describe your workload (at least 10 characters)').max(2000),
  currentProviders: z.string().trim().max(300).optional(),
  expectedVolume: z.string().trim().max(120).optional(),
  deploymentConstraints: z.string().trim().max(500).optional(),
  timing: z.string().trim().max(120).optional(),
  utmSource: z.string().trim().max(120).optional(),
  utmMedium: z.string().trim().max(120).optional(),
  utmCampaign: z.string().trim().max(120).optional(),
  referrer: z.string().trim().max(300).optional(),
  pagePath: z.string().trim().max(200).optional(),
  website: z.string().max(200).optional(),
});

customerRouter.post(
  '/evaluation-leads',
  createAdminRateLimiter(10),
  (req: Request, res: Response) => {
    const parsed = evaluationLeadSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      res.status(400).json({
        error: {
          message: first ? first.message : 'Invalid evaluation request',
          fields: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })),
        },
      });
      return;
    }
    const d = parsed.data;
    if (d.website && d.website.trim() !== '') {
      res.status(400).json({ error: { message: 'Invalid submission' } });
      return;
    }
    const cleanOpt = (v: string | undefined) => (v && v.trim() !== '' ? v.trim() : null);
    const info = getDb().prepare(`
      INSERT INTO evaluation_leads (
        name, email, company, workload,
        current_providers, expected_volume, deployment_constraints, timing,
        utm_source, utm_medium, utm_campaign, referrer, page_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      d.name,
      normalizeEmail(d.email),
      d.company,
      d.workload,
      cleanOpt(d.currentProviders),
      cleanOpt(d.expectedVolume),
      cleanOpt(d.deploymentConstraints),
      cleanOpt(d.timing),
      cleanOpt(d.utmSource),
      cleanOpt(d.utmMedium),
      cleanOpt(d.utmCampaign),
      cleanOpt(d.referrer),
      cleanOpt(d.pagePath),
    );
    const id = Number(info.lastInsertRowid);
    const reference = `EVAL-${String(id).padStart(4, '0')}`;
    const row = getDb().prepare('SELECT created_at FROM evaluation_leads WHERE id = ?').get(id) as { created_at: string };
    void sendEvaluationLeadMail({
      reference,
      name: d.name,
      email: normalizeEmail(d.email),
      company: d.company,
      workload: d.workload,
      currentProviders: cleanOpt(d.currentProviders),
      expectedVolume: cleanOpt(d.expectedVolume),
      deploymentConstraints: cleanOpt(d.deploymentConstraints),
      timing: cleanOpt(d.timing),
    }).catch(() => undefined);

    res.status(201).json({
      id,
      reference,
      createdAt: row.created_at,
      message: 'Technical evaluation request recorded.',
    });
  },
);

// ---------------------------------------------------- privacy-safe funnel log

const FUNNEL_EVENTS = [
  'cta_clicked',
  'signup_started',
  'signup_completed',
  'email_verified',
  'api_key_created',
  'quickstart_started',
  'first_api_request_succeeded',
  'first_api_request_failed',
  'budget_configured',
  'pricing_viewed',
  'demo_form_started',
  'demo_form_submitted',
  'demo_booked',
  'checkout_started',
  'checkout_completed',
  'team_workspace_created',
] as const;

const funnelEventSchema = z.object({
  event: z.enum(FUNNEL_EVENTS),
  pagePath: z.string().trim().max(80).optional(),
  ctaLocation: z.string().trim().max(80).optional(),
  integrationType: z.string().trim().max(80).optional(),
  errorCategory: z.string().trim().max(80).optional(),
  utmSource: z.string().trim().max(80).optional(),
});

function sanitizeFunnelMeta(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/sk-cp-|xlaunch-|bearer\s+|@/i.test(trimmed)) return '[redacted]';
  return trimmed.slice(0, 80);
}

customerRouter.post(
  '/funnel-events',
  createAdminRateLimiter(120),
  (req: Request, res: Response) => {
    const parsed = funnelEventSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { message: 'Invalid funnel event' } });
      return;
    }
    const d = parsed.data;
    const db = getDb();
    const info = db.prepare(`
      INSERT INTO funnel_events (event_name, page_path, cta_location, integration_type, error_category, utm_source)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      d.event,
      sanitizeFunnelMeta(d.pagePath),
      sanitizeFunnelMeta(d.ctaLocation),
      sanitizeFunnelMeta(d.integrationType),
      sanitizeFunnelMeta(d.errorCategory),
      sanitizeFunnelMeta(d.utmSource),
    );
    const id = Number(info.lastInsertRowid);
    if (id % 500 === 0) {
      db.prepare('DELETE FROM funnel_events WHERE id <= ?').run(Math.max(0, id - 50_000));
    }
    res.status(202).json({ ok: true });
  },
);
