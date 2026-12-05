// Migration: wallet-ownership challenges
// Created: 2026-12-05
//
// DOWN: reversible
//
// Registering a paying wallet used to need nothing but a session: anyone who
// signed up (and verified an email) could attach ANY address, including one
// they did not control — the address that actually pays from it never has to
// ask. A challenge row is the proof-of-ownership slip: the gateway hands out a
// one-time nonce bound to one customer, one chain and one address, and the
// attach route only accepts a signature made with that address's own key.
//
// Like every other credential in this file's siblings, the nonce is stored
// HASHED, never raw: a database that leaks must not hand out live challenges.
// The lifetime is ten minutes and the row burns on first use, so a nonce read
// from a leaked dump is worth almost nothing even before the signature check.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_wallet_challenges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      chain TEXT NOT NULL,
      -- The address in its stored (normalized) form, matching customer_wallets.
      address TEXT NOT NULL,
      nonce_hash TEXT NOT NULL UNIQUE,
      expires_at_ms INTEGER NOT NULL,
      used_at_ms INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_customer_wallet_challenges_customer
      ON customer_wallet_challenges(customer_id, expires_at_ms);
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS customer_wallet_challenges;');
}
