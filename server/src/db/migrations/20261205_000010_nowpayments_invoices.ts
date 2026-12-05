// Migration: NOWPayments.io checkout invoices
// Created: 2026-12-05
//
// DOWN: reversible
//
// Tracks hosted NOWPayments invoices (and sandbox test checkouts) initiated
// from the customer portal. Settlement remains idempotent through `payments`'
// UNIQUE(chain, tx_hash) constraint while `customer_invoices` lets the portal
// list pending/finished top-ups, prevent order-amount tampering on IPN arrival,
// and run isolated sandbox simulations when test mode is enabled.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL UNIQUE,
      invoice_id TEXT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      amount_cents INTEGER NOT NULL,
      usd_micros INTEGER NOT NULL,
      pay_currency TEXT,
      sandbox INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      invoice_url TEXT,
      payment_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_customer_invoices_customer
      ON customer_invoices(customer_id, id DESC);
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS customer_invoices;');
}
