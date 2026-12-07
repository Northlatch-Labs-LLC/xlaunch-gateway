import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { accountCapStatusFor, exceededAccountCapForProfile, exceededCap } from '../../services/client-profile-quota.js';

/**
 * The Team shared budget. Per-key caps existed; nothing summed a customer's
 * keys, so five keys meant five independent allowances and "shared budget" had
 * no enforcement point. The account cap is the number that bounds them together.
 */
beforeEach(() => { initDb(':memory:'); });
afterEach(() => { initDb(':memory:'); });

function customer(email: string, accountCap: number | null): number {
  const r = getDb().prepare(`
    INSERT INTO customers (email, password_hash, balance_micros, disabled, email_verified, account_token_cap, account_cap_period)
    VALUES (?, 'x', 0, 0, 1, ?, 'month')
  `).run(email, accountCap);
  return Number(r.lastInsertRowid);
}
function key(customerId: number, name: string, tokenCap: number | null): number {
  const r = getDb().prepare(`INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, customer_id, token_cap, cap_period) VALUES (?, ?, 'k', 'i', 'a', ?, ?, 'month')`)
    .run(name, `${name}-${customerId}-${Math.random()}`, customerId, tokenCap);
  return Number(r.lastInsertRowid);
}
function usage(profileId: number, tokens: number): void {
  const period = new Date().toISOString().slice(0, 7);
  getDb().prepare(`INSERT INTO client_profile_usage (profile_id, period_start, input_tokens, output_tokens, requests) VALUES (?, ?, ?, 0, 1)
    ON CONFLICT(profile_id, period_start) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens, requests = requests + 1`)
    .run(profileId, period, tokens);
}

describe('account cap', () => {
  it('sums every key the customer owns and refuses only when the TOTAL crosses the cap', () => {
    const c = customer('team@x.test', 1_000);
    const a = key(c, 'a', null), b = key(c, 'b', null);
    usage(a, 400); usage(b, 400);           // 800 total, under
    expect(exceededAccountCapForProfile(a)).toBeUndefined();
    usage(b, 300);                            // 1,100 total, over — no single key is over anything
    const s = exceededAccountCapForProfile(a);
    expect(s?.exceeded).toBe(true);
    expect(s?.used).toBe(1_100);
    expect(s?.remaining).toBe(0);
    expect(exceededAccountCapForProfile(b)?.code ?? true).toBe(true); // sibling key refused too
    expect(exceededCap(a)).toBeUndefined();   // the per-key cap is untouched
  });

  it('is inert when the customer has no account cap', () => {
    const c = customer('solo@x.test', null);
    const a = key(c, 'a', 100);
    usage(a, 5_000);
    expect(accountCapStatusFor(c)).toBeUndefined();
    expect(exceededAccountCapForProfile(a)).toBeUndefined();
  });

  it('an unknown profile has no account cap', () => {
    expect(exceededAccountCapForProfile(999_999)).toBeUndefined();
  });
});
