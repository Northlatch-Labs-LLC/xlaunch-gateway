// Wallet ownership: strict per-chain address validation, the one-time
// challenge a customer must sign with the wallet's own key, and the signature
// check the attach route demands before a row lands in customer_wallets.
//
// Registering a paying wallet used to need nothing but a session. That let
// anyone attach an address they did not control — and, because crediting
// matches by sender, siphon the next payment that address sent to the
// treasury. The challenge closes it: the gateway hands out a random nonce
// bound to one customer, one chain and one address, and only a signature made
// with that address's key attaches the wallet.
//
// Address rules are strict per chain: Sui accounts are 32 bytes of hex and EVM
// accounts 20. A 40-hex EVM address typed under chain 'sui' would previously
// be zero-padded into a Sui address that belongs to nobody; this module is the
// one place that decides what an address must look like, and both the routes
// and the payment watcher's stored forms agree with it.

import crypto from 'crypto';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import { verifyMessage } from 'viem';
import { getDb } from '../db/index.js';
import { hashToken } from './customer-auth.js';
import { normalizeSuiAddress } from './payment-watcher.js';

/** The chains a customer may register a wallet on. */
export type WalletChain = 'sui' | 'ethereum' | 'base';

/** What an address of each chain must look like exactly: `0x` plus hex. */
const ADDRESS_PATTERNS: Record<WalletChain, RegExp> = {
  sui: /^0x[0-9a-fA-F]{64}$/,
  ethereum: /^0x[0-9a-fA-F]{40}$/,
  base: /^0x[0-9a-fA-F]{40}$/,
};

/**
 * Validate an address strictly for its chain.
 *
 * The route rejects before this returns anything: a 40-hex value under chain
 * 'sui' is NOT a Sui address, and no amount of padding makes it one — padding
 * is for the chain's own short spellings, not for addresses of another family.
 * @param chain - the chain the address claims to be on.
 * @param address - the address as supplied.
 * @returns whether the address is well-formed for that chain.
 */
export function isValidWalletAddress(chain: string, address: string): boolean {
  const pattern = ADDRESS_PATTERNS[chain as WalletChain];
  return pattern !== undefined && pattern.test(address);
}

/**
 * Normalize an address for storage — the same helper the payment watcher's
 * comparisons go through. Input must already have passed
 * {@link isValidWalletAddress}; EVM addresses fold to lowercase (they are
 * case-insensitive on chain), and a validated Sui address is already its own
 * 64-hex canonical form, lowercased here for uniform storage.
 * @param chain - the validated chain.
 * @param address - the validated address.
 * @returns the address as it is stored and matched against.
 */
export function normalizeWalletAddress(chain: string, address: string): string {
  if (chain === 'sui') return normalizeSuiAddress(address);
  return address.trim().toLowerCase();
}

/** The message a customer signs to prove the wallet is theirs.
 *
 * The exact bytes matter: the signature check below hashes this very string,
 * so the challenge response hands it to the client verbatim rather than
 * letting each client reassemble it.
 * @param address - the address in stored form.
 * @param nonce - the one-time challenge nonce, raw.
 * @returns the personal message to sign. */
export function walletChallengeMessage(address: string, nonce: string): string {
  return `xlaunch-gateway wallet attach\nnonce: ${nonce}\naddress: ${address}`;
}

/** How long a challenge stays usable. Short: a nonce is a credential. */
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

/** A challenge that was minted. The nonce is returned once and never stored. */
export interface WalletChallenge {
  nonce: string;
  /** The exact personal message the wallet must sign. */
  message: string;
  expiresAtMs: number;
}

/**
 * Mint a one-time wallet-ownership challenge.
 *
 * The nonce is random 32 bytes, stored only as its SHA-256 digest, and bound
 * to the asking customer plus the exact chain and address it names — a nonce
 * minted for one address cannot attach another. Expired and already-burned
 * rows are swept on every mint, which keeps the table small without a
 * sweeper of its own.
 *
 * @param customerId - the account that will attach the wallet.
 * @param chain - the validated chain.
 * @param address - the address in stored (normalized) form.
 * @returns the challenge to hand to the client.
 */
export function createWalletChallenge(customerId: number, chain: string, address: string): WalletChallenge {
  const db = getDb();
  const now = Date.now();
  db.prepare(
    'DELETE FROM customer_wallet_challenges WHERE expires_at_ms < ? OR used_at_ms IS NOT NULL',
  ).run(now);
  const nonce = crypto.randomBytes(32).toString('hex');
  const expiresAtMs = now + CHALLENGE_TTL_MS;
  db.prepare(`
    INSERT INTO customer_wallet_challenges (customer_id, chain, address, nonce_hash, expires_at_ms)
    VALUES (?, ?, ?, ?, ?)
  `).run(customerId, chain, address, hashToken(nonce), expiresAtMs);
  return { nonce, message: walletChallengeMessage(address, nonce), expiresAtMs };
}

/** Why an attach could not complete. The caller decides what to say. */
export type WalletVerifyFailure = 'invalid_challenge' | 'bad_signature';

/**
 * Consume a challenge and verify the signature that answers it.
 *
 * The burn happens BEFORE the signature is checked: a nonce answers exactly
 * one attempt, so a failed verify (or a replayed one) cannot keep its
 * challenge alive for a second try. The challenge must match the asking
 * customer, the chain and the stored address in the same breath.
 *
 * Sui verifies an Ed25519 personal-message signature per the Sui spec — the
 * signed bytes are blake2b-256 over `b"Sui Signed Message:\n" || bcs(message)`,
 * and the wallet's serialized signature carries its own public key — through
 * `@mysten/sui`, the SDK's own implementation of that scheme. EVM verifies an
 * EIP-191 `personal_sign` recovery through viem. Both check the recovered
 * identity against the address being attached, so a signature from a
 * different wallet never passes.
 *
 * @param customerId - the account the challenge was minted for.
 * @param chain - the validated chain.
 * @param address - the address in stored (normalized) form.
 * @param nonce - the raw nonce the client holds.
 * @param signature - the wallet's signature over the challenge message.
 * @returns ok, or the reason the attach was refused.
 */
export async function verifyWalletOwnership(
  customerId: number,
  chain: string,
  address: string,
  nonce: string,
  signature: string,
): Promise<{ ok: true } | { ok: false; failure: WalletVerifyFailure }> {
  const db = getDb();
  const hash = hashToken(nonce);
  const row = db.prepare(`
    SELECT id, expires_at_ms FROM customer_wallet_challenges
    WHERE nonce_hash = ? AND customer_id = ? AND chain = ? AND address = ? AND used_at_ms IS NULL
  `).get(hash, customerId, chain, address) as { id: number; expires_at_ms: number } | undefined;
  if (!row || row.expires_at_ms < Date.now()) return { ok: false, failure: 'invalid_challenge' };

  // One burn, one attempt — even when the signature below is wrong.
  db.prepare('UPDATE customer_wallet_challenges SET used_at_ms = ? WHERE id = ?')
    .run(Date.now(), row.id);

  const message = walletChallengeMessage(address, nonce);
  const verified = await (chain === 'sui'
    ? verifySuiPersonalMessage(message, address, signature)
    : verifyEvmPersonalSign(message, address, signature));
  if (!verified) return { ok: false, failure: 'bad_signature' };
  return { ok: true };
}

/**
 * Verify a Sui personal-message signature against the attaching address.
 * @param message - the exact challenge message, UTF-8.
 * @param address - the stored Sui address.
 * @param signature - the wallet's serialized signature.
 * @returns whether the signature proves control of the address.
 */
async function verifySuiPersonalMessage(message: string, address: string, signature: string): Promise<boolean> {
  try {
    const bytes = new TextEncoder().encode(message);
    await verifyPersonalMessageSignature(bytes, signature, { address, offline: true });
    // The SDK hands back the public key on success and rejects on any
    // mismatch: wrong key, wrong message, or an address the signature does
    // not resolve to.
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify an EIP-191 `personal_sign` signature against the attaching address.
 * @param message - the exact challenge message, UTF-8.
 * @param address - the stored EVM address.
 * @param signature - the `0x`-prefixed signature.
 * @returns whether the signature recovers to the address.
 */
async function verifyEvmPersonalSign(message: string, address: string, signature: string): Promise<boolean> {
  try {
    // A signature that is not even `0x`-hex makes viem throw rather than
    // return false; either way it is a failed verify, not a crashed request.
    return await verifyMessage({
      address: `0x${address.replace(/^0x/, '')}`,
      message,
      signature: signature as `0x${string}`,
    });
  } catch {
    return false;
  }
}
