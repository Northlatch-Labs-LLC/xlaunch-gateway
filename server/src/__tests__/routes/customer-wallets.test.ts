// Wallet attach with proof of ownership: strict per-chain address shapes, the
// one-time challenge a customer must sign with the wallet's own key, the
// operator blocklist, and the payment watcher's refusal to credit a transfer
// whose sender is the treasury (or any other blocklisted address).
//
// Signatures here are real ones, produced the way a wallet produces them: the
// Sui side via the SDK's Ed25519 keypair (the same personal-message scheme the
// server verifies), the EVM side via a viem account doing EIP-191
// personal_sign.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, setSetting } from '../../db/index.js';
import { createCustomer, createCustomerSession } from '../../services/customer-auth.js';
import { recordTransfer, walletBlocklist } from '../../services/payment-watcher.js';
import { walletChallengeMessage } from '../../services/wallet-verify.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

/** A verified customer with a session, so the wallet routes are reachable. */
function verifiedCustomer(email: string): string {
  const customer = createCustomer(email, 'a-tidy-password-1');
  getDb().prepare('UPDATE customers SET email_verified = 1 WHERE id = ?').run(customer.id);
  return createCustomerSession(customer.id);
}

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

describe('customer wallet attach', () => {
  let app: Express;
  let session = '';

  /** Mint a challenge and sign it with the given Sui wallet. */
  async function signedSuiAttach(keypair: Ed25519Keypair) {
    const address = keypair.getPublicKey().toSuiAddress();
    const challenge = await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'sui', address }, session);
    expect(challenge.status).toBe(200);
    const message = String(challenge.body?.message);
    const signed = await keypair.signPersonalMessage(new TextEncoder().encode(message));
    return {
      address,
      nonce: String(challenge.body?.nonce),
      message,
      signature: signed.signature,
    };
  }

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    session = verifiedCustomer('wallet-owner@example.com');
    // A second, still-unverified account for the gate checks.
    createCustomer('unverified@example.com', 'a-tidy-password-1');
  });

  beforeEach(() => {
    delete process.env.WALLET_BLOCKLIST;
    setSetting('payments_sui_treasury_address', '');
    setSetting('payments_evm_treasury_address', '');
  });

  afterEach(() => {
    delete process.env.WALLET_BLOCKLIST;
  });

  it('walks mint, sign, attach — and stores the normalized address', async () => {
    const keypair = new Ed25519Keypair();
    const attach = await signedSuiAttach(keypair);

    // The message the wallet signed is the exact documented form.
    expect(attach.message).toBe(walletChallengeMessage(attach.address, attach.nonce));

    const done = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: attach.address, challenge: attach.nonce, signature: attach.signature,
    }, session);
    expect(done.status).toBe(201);
    expect(done.body?.address).toBe(attach.address);

    const row = getDb().prepare('SELECT address FROM customer_wallets WHERE chain = ?').get('sui') as { address: string };
    expect(row.address).toBe(attach.address);
  });

  it('does the same for an EVM chain, folding the address to lowercase', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const challenge = await call(app, 'POST', '/customer-api/wallets/challenge', {
      chain: 'base', address: account.address,
    }, session);
    expect(challenge.status).toBe(200);
    const signature = await account.signMessage({ message: String(challenge.body?.message) });

    const done = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'base', address: account.address, challenge: challenge.body?.nonce, signature,
    }, session);
    expect(done.status).toBe(201);
    expect(done.body?.address).toBe(account.address.toLowerCase());
  });

  it('rejects the validation matrix: EVM-under-sui, wrong lengths, non-hex', async () => {
    const challengesBefore = getDb().prepare('SELECT COUNT(*) AS n FROM customer_wallet_challenges').get() as { n: number };
    const cases: { chain: string; address: string }[] = [
      // A 40-hex EVM address is not a Sui address; padding it would invent one.
      { chain: 'sui', address: `0x${'a'.repeat(40)}` },
      // Sui must be exactly 64 hex.
      { chain: 'sui', address: `0x${'a'.repeat(63)}` },
      { chain: 'sui', address: `0x${'a'.repeat(65)}` },
      // EVM must be exactly 40 hex.
      { chain: 'base', address: `0x${'a'.repeat(39)}` },
      { chain: 'ethereum', address: `0x${'a'.repeat(41)}` },
      // No hex at all.
      { chain: 'sui', address: '0xzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' },
      { chain: 'base', address: 'not-an-address' },
      // Missing the 0x prefix.
      { chain: 'base', address: 'a'.repeat(40) },
    ];
    for (const body of cases) {
      const challenge = await call(app, 'POST', '/customer-api/wallets/challenge', body, session);
      expect(challenge.status, JSON.stringify(body)).toBe(400);
      const attach = await call(app, 'POST', '/customer-api/wallets', {
        ...body, challenge: 'x', signature: 'y',
      }, session);
      expect(attach.status, JSON.stringify(body)).toBe(400);
    }
    // No case in the matrix minted anything.
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM customer_wallet_challenges').get()).toEqual(challengesBefore);
  });

  it('accepts checksummed EVM casing but stores and matches lowercase', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const upper = account.address.toUpperCase().replace('0X', '0x');
    const challenge = await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'base', address: upper }, session);
    expect(challenge.status).toBe(200);
    // The message carries the stored form, so the wallet signs what will match.
    expect(String(challenge.body?.message)).toContain(account.address.toLowerCase());
  });

  it('refuses an unverified account on both routes', async () => {
    const login = await call(app, 'POST', '/customer-api/login', {
      email: 'unverified@example.com', password: 'a-tidy-password-1',
    });
    const unverified = String(login.body?.token);
    expect((await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'base', address: `0x${'b'.repeat(40)}` }, unverified)).status).toBe(403);
    expect((await call(app, 'POST', '/customer-api/wallets', { chain: 'base', address: `0x${'b'.repeat(40)}`, challenge: 'x', signature: 'y' }, unverified)).status).toBe(403);
  });

  it('refuses a reused nonce even when the signature is good', async () => {
    const attach = await signedSuiAttach(new Ed25519Keypair());
    const first = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: attach.address, challenge: attach.nonce, signature: attach.signature,
    }, session);
    expect(first.status).toBe(201);
    getDb().prepare('DELETE FROM customer_wallets').run();

    const replay = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: attach.address, challenge: attach.nonce, signature: attach.signature,
    }, session);
    expect(replay.status).toBe(400);
    expect(replay.body?.error?.message).toMatch(/challenge/i);
  });

  it('refuses an expired challenge', async () => {
    const attach = await signedSuiAttach(new Ed25519Keypair());
    getDb().prepare('UPDATE customer_wallet_challenges SET expires_at_ms = ?').run(Date.now() - 1);
    const done = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: attach.address, challenge: attach.nonce, signature: attach.signature,
    }, session);
    expect(done.status).toBe(400);
  });

  it('burns the nonce on a bad signature, so the right one cannot reuse it', async () => {
    const impostor = new Ed25519Keypair();
    const attach = await signedSuiAttach(new Ed25519Keypair());
    const wrongSignature = (await impostor.signPersonalMessage(new TextEncoder().encode(attach.message))).signature;

    const bad = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: attach.address, challenge: attach.nonce, signature: wrongSignature,
    }, session);
    expect(bad.status).toBe(400);
    expect(bad.body?.error?.message).toMatch(/signature/i);

    // One burn, one attempt: the honest signature for the same nonce is now dead.
    const honest = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: attach.address, challenge: attach.nonce, signature: attach.signature,
    }, session);
    expect(honest.status).toBe(400);
  });

  it('binds the challenge to the exact address it was minted for', async () => {
    const first = new Ed25519Keypair();
    const second = new Ed25519Keypair();
    const attach = await signedSuiAttach(first);
    const other = second.getPublicKey().toSuiAddress();
    const challengeForOther = await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'sui', address: other }, session);
    const movedMessage = String(challengeForOther.body?.message);
    const movedSignature = (await second.signPersonalMessage(new TextEncoder().encode(movedMessage))).signature;

    const done = await call(app, 'POST', '/customer-api/wallets', {
      chain: 'sui', address: other, challenge: attach.nonce, signature: movedSignature,
    }, session);
    expect(done.status).toBe(400);
  });

  it('refuses a WALLET_BLOCKLIST address at the challenge and at attach', async () => {
    process.env.WALLET_BLOCKLIST = `0x${'C'.repeat(40)}, 0x${'d'.repeat(64)}`;
    const evm = `0x${'c'.repeat(40)}`;
    const sui = `0x${'d'.repeat(64)}`;

    expect((await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'base', address: evm }, session)).status).toBe(403);
    expect((await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'sui', address: sui }, session)).status).toBe(403);
    // Attach cannot be reached without a challenge, but the route still checks.
    expect((await call(app, 'POST', '/customer-api/wallets', {
      chain: 'base', address: evm, challenge: 'x', signature: 'y',
    }, session)).status).toBe(403);

    // Unlisted addresses still mint.
    expect((await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'base', address: `0x${'e'.repeat(40)}` }, session)).status).toBe(200);
  });

  it('hard-blocks the configured treasury addresses without being told', async () => {
    const suiTreasury = `0x${'1'.repeat(64)}`;
    const evmTreasury = `0x${'2'.repeat(40)}`;
    setSetting('payments_sui_treasury_address', suiTreasury);
    setSetting('payments_evm_treasury_address', evmTreasury);

    expect((await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'sui', address: suiTreasury }, session)).status).toBe(403);
    expect((await call(app, 'POST', '/customer-api/wallets/challenge', { chain: 'base', address: evmTreasury }, session)).status).toBe(403);
    expect(walletBlocklist().has(suiTreasury)).toBe(true);
    expect(walletBlocklist().has(evmTreasury)).toBe(true);
  });
});

describe('payment watcher sender guard', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    delete process.env.WALLET_BLOCKLIST;
    // Fresh tables per case; the watcher credit path reads both.
    getDb().prepare('DELETE FROM billing_ledger').run();
    getDb().prepare('DELETE FROM payments').run();
    getDb().prepare('DELETE FROM customer_wallets').run();
    setSetting('payments_watcher_enabled', 'true');
    setSetting('billing_sui_usd_rate', '1');
    setSetting('payments_sui_treasury_address', '');
  });

  afterEach(() => {
    delete process.env.WALLET_BLOCKLIST;
  });

  const TREASURY = `0x${'1'.repeat(64)}`;
  const PAYER = `0x${'a'.repeat(64)}`;
  const BLOCKED = `0x${'b'.repeat(64)}`;

  function registerCustomerWithWallet(address: string): number {
    const customer = createCustomer(`payer-${address.slice(2, 8)}@example.com`, 'a-tidy-password-1');
    getDb().prepare('INSERT INTO customer_wallets (customer_id, chain, address) VALUES (?, ?, ?)')
      .run(customer.id, 'sui', address);
    return customer.id;
  }

  it('credits a transfer from a registered, unlisted sender (positive control)', () => {
    registerCustomerWithWallet(PAYER);
    expect(recordTransfer({
      chain: 'sui', txHash: 'GOOD1', fromAddress: PAYER, asset: 'SUI',
      amountAtomic: 1_000_000_000n, blockTime: null,
    })).toBe(true);
    const row = getDb().prepare('SELECT status, customer_id FROM payments WHERE tx_hash = ?').get('GOOD1') as { status: string; customer_id: number };
    expect(row.status).toBe('credited');
    expect(row.customer_id).not.toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM billing_ledger').get()).toEqual({ n: 1 });
  });

  it('records but never credits a transfer whose sender is the treasury', () => {
    setSetting('payments_sui_treasury_address', TREASURY);
    // A customer registered the treasury address itself — the self-payment shape.
    registerCustomerWithWallet(TREASURY);
    expect(recordTransfer({
      chain: 'sui', txHash: 'SELF1', fromAddress: TREASURY, asset: 'SUI',
      amountAtomic: 1_000_000_000n, blockTime: null,
    })).toBe(true);
    const row = getDb().prepare('SELECT status, customer_id FROM payments WHERE tx_hash = ?').get('SELF1') as { status: string; customer_id: number | null };
    expect(row.status).toBe('unmatched');
    expect(row.customer_id).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM billing_ledger').get()).toEqual({ n: 0 });
  });

  it('records but never credits a transfer from an env-blocklisted sender', () => {
    process.env.WALLET_BLOCKLIST = BLOCKED;
    registerCustomerWithWallet(BLOCKED);
    expect(recordTransfer({
      chain: 'sui', txHash: 'BLOK1', fromAddress: BLOCKED, asset: 'SUI',
      amountAtomic: 1_000_000_000n, blockTime: null,
    })).toBe(true);
    const row = getDb().prepare('SELECT status, customer_id FROM payments WHERE tx_hash = ?').get('BLOK1') as { status: string; customer_id: number | null };
    expect(row.status).toBe('unmatched');
    expect(row.customer_id).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM billing_ledger').get()).toEqual({ n: 0 });
  });
});
