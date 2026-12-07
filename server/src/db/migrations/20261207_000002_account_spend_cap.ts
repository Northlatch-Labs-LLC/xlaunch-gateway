// Migration: account-level spend cap shared across every key a customer owns
// Created: 2026-12-07
//
// DOWN: reversible
//
// Token caps existed per client profile (per key). A team that issues five keys
// had five independent caps and no number that summed them, so the plan's
// "shared budget for the workspace" had no enforcement point. This adds an
// optional account cap: when set, the customer's keys together may not exceed
// account_token_cap tokens per account_cap_period. Per-key caps still apply
// underneath. Two nullable/defaulted columns on customers; nothing else moves.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    ALTER TABLE customers ADD COLUMN account_token_cap   INTEGER;
    ALTER TABLE customers ADD COLUMN account_cap_period  TEXT NOT NULL DEFAULT 'month';
  `);
}

export function down(db: Db): void {
  db.exec(`
    ALTER TABLE customers DROP COLUMN account_cap_period;
    ALTER TABLE customers DROP COLUMN account_token_cap;
  `);
}
