// Harness access: mint and verify the tokens that let a registered customer
// open the hosted harness without signing in again there.
//
// The flow: the site's account page (or a welcome email) carries a link to the
// harness's /auth/access with one of these tokens; the harness answers it by
// asking this gateway to verify the token, and signs the visitor in when the
// answer names a live account. The gateway stays the single identity authority
// — the harness holds no account store of its own and learns nothing beyond
// the account's address.
//
// Tokens are multi-use within their lifetime: the same person clicks the
// emailed link, then the account button, then the email again, and every one
// of those is the same account asking for the same chat surface. The lifetime
// is what bounds them, not single use.

import crypto from 'node:crypto';
import { getDb } from '../db/index.js';
import { hashToken } from './customer-auth.js';
import type { Scheduler } from '../lib/scheduler.js';

/** How long an access token stays usable. A link is a credential. */
const ACCESS_TTL_MS = 24 * 60 * 60 * 1000;

/** How many live tokens one account may hold at once. */
const MAX_ACTIVE_TOKENS_PER_CUSTOMER = 5;

/** How often the background prune sweeps expired rows. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** An access token that was minted. The raw token is returned once and never stored. */
export interface HarnessAccess {
  token: string;
  expiresAtMs: number;
}

/** The account an access token names. */
export interface HarnessAccessAccount {
  id: number;
  email: string;
}

/**
 * Mint an access token for a customer.
 *
 * An account holds at most {@link MAX_ACTIVE_TOKENS_PER_CUSTOMER} live tokens.
 * Hitting the cap refuses — it never revokes an older token on its own:
 * revoking is the account holder's explicit act, done from the list the
 * account page shows, not a side effect of minting one link too many.
 * @param customerId - the account the token opens the harness for.
 * @returns the token and its expiry. The token is stored hashed.
 * @throws with code 'harness_token_limit' when the account is at the cap.
 */
export function mintHarnessAccess(customerId: number): HarnessAccess {
  const db = getDb();
  const active = db.prepare(
    'SELECT COUNT(*) AS n FROM customer_harness_access WHERE customer_id = ? AND expires_at_ms > ?',
  ).get(customerId, Date.now()) as { n: number };
  if (active.n >= MAX_ACTIVE_TOKENS_PER_CUSTOMER) {
    const err = new Error('harness token limit reached') as Error & { code?: string };
    err.code = 'harness_token_limit';
    throw err;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAtMs = Date.now() + ACCESS_TTL_MS;
  db.prepare(
    'INSERT INTO customer_harness_access (token_hash, customer_id, expires_at_ms) VALUES (?, ?, ?)',
  ).run(hashToken(token), customerId, expiresAtMs);
  return { token, expiresAtMs };
}

/** One live token of the customer's own, as the account page lists it. */
export interface HarnessAccessTokenView {
  id: number;
  createdAt: string;
  expiresAtMs: number;
}

/**
 * List a customer's live access tokens. Expired rows are invisible here even
 * before the prune collects them.
 * @param customerId - the account whose tokens to list.
 * @returns the live tokens, oldest first.
 */
export function listHarnessAccess(customerId: number): HarnessAccessTokenView[] {
  const rows = getDb().prepare(`
    SELECT id, created_at, expires_at_ms FROM customer_harness_access
    WHERE customer_id = ? AND expires_at_ms > ?
    ORDER BY id
  `).all(customerId, Date.now()) as { id: number; created_at: string; expires_at_ms: number }[];
  return rows.map(row => ({ id: row.id, createdAt: row.created_at, expiresAtMs: row.expires_at_ms }));
}

/**
 * Revoke one of a customer's own tokens.
 * @param customerId - the account asking.
 * @param id - the token id to revoke.
 * @returns whether a live row of theirs was revoked.
 */
export function revokeHarnessAccess(customerId: number, id: number): boolean {
  const info = getDb().prepare(
    'DELETE FROM customer_harness_access WHERE id = ? AND customer_id = ?',
  ).run(id, customerId);
  return info.changes > 0;
}

/**
 * Sweep expired rows. Cheap, index-backed, and safe to call often. Expired
 * rows are already invisible to every read; this is what keeps the table
 * itself from growing without end.
 * @returns how many rows were collected.
 */
export function pruneExpiredHarnessAccess(): number {
  const info = getDb().prepare('DELETE FROM customer_harness_access WHERE expires_at_ms < ?')
    .run(Date.now());
  return info.changes;
}

/**
 * Prune once now, then hourly for the life of the process. Wired at boot,
 * where the other maintenance loops start; the immediate pass means an
 * install that has been collecting rows since before the prune existed is
 * clean from its first boot with this.
 * @param scheduler - the process scheduler.
 * @returns a function that stops the hourly prune.
 */
export function startHarnessAccessPrune(scheduler: Scheduler): () => void {
  pruneExpiredHarnessAccess();
  return scheduler.every(PRUNE_INTERVAL_MS, () => {
    pruneExpiredHarnessAccess();
  }, { name: 'harness-access-prune' });
}

/**
 * Resolve an access token to its account, ignoring expired rows.
 * @param token - the token from the access link.
 * @returns the named account, or null.
 */
export function verifyHarnessAccess(token: string | undefined | null): HarnessAccessAccount | null {
  if (!token || token.length > 200) return null;
  const row = getDb().prepare(`
    SELECT c.id, c.email, c.disabled, a.expires_at_ms
    FROM customer_harness_access a JOIN customers c ON c.id = a.customer_id
    WHERE a.token_hash = ?
  `).get(hashToken(token)) as { id: number; email: string; disabled: number; expires_at_ms: number } | undefined;
  if (!row || row.disabled === 1) return null;
  if (row.expires_at_ms < Date.now()) return null;
  return { id: row.id, email: row.email };
}
