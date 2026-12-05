// Migration: stable ids for harness access tokens
// Created: 2026-12-05
//
// DOWN: reversible
//
// `customer_harness_access` keyed its rows on the token hash alone, so an
// account holder had nothing stable to name when asking to revoke one link:
// "delete by token hash" means handing the raw credential around, and the
// implicit rowid shifts under a VACUUM. The table is rebuilt with an explicit
// autoincrement id, copying every existing row unchanged — the token hashes,
// owners, and expiries all survive; only the way a row is named changes. This
// is the standard SQLite table-rebuild (new table, copy, drop, rename) because
// ALTER TABLE cannot add a PRIMARY KEY column.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_harness_access_with_ids (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash    TEXT NOT NULL UNIQUE,
      customer_id   INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      expires_at_ms INTEGER NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO customer_harness_access_with_ids (token_hash, customer_id, expires_at_ms, created_at)
      SELECT token_hash, customer_id, expires_at_ms, created_at FROM customer_harness_access;
    DROP TABLE customer_harness_access;
    ALTER TABLE customer_harness_access_with_ids RENAME TO customer_harness_access;
    CREATE INDEX IF NOT EXISTS idx_customer_harness_access_customer
      ON customer_harness_access(customer_id, expires_at_ms);
  `);
}

export function down(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_harness_access_without_ids (
      token_hash    TEXT PRIMARY KEY,
      customer_id   INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      expires_at_ms INTEGER NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO customer_harness_access_without_ids (token_hash, customer_id, expires_at_ms, created_at)
      SELECT token_hash, customer_id, expires_at_ms, created_at FROM customer_harness_access;
    DROP TABLE customer_harness_access;
    ALTER TABLE customer_harness_access_without_ids RENAME TO customer_harness_access;
  `);
}
