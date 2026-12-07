// Migration: route economics — per-model pricing and per-request cost
// Created: 2026-12-07
//
// DOWN: reversible
//
// Every request was billed at one operator-set flat rate (usd_per_million_tokens)
// regardless of model, and nothing recorded what the PROVIDER charged. Margin by
// route was therefore uncomputable, and a flat rate that is profitable on a small
// model is loss-making on a premium one. This adds:
//   model_pricing — per platform/model: what Xlaunch charges (input/output/cached)
//     and what the upstream provider charges (upstream_*). All in USD per million
//     tokens, stored as micro-dollars per token so integer math stays exact.
//   requests.usd_micros_charged / usd_micros_cost — revenue and upstream cost for
//     the request, so every served row carries its own contribution.
// Nullable columns and a new table only: no existing row changes meaning.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    -- Xlaunch's CHARGE side only. The upstream COST side already lives on
    -- models.paid_input_per_m / paid_output_per_m (db/model-pricing.ts,
    -- refreshed from the OpenRouter snapshot on every boot). Keeping the two
    -- apart is the point: margin = this table minus that one.
    CREATE TABLE IF NOT EXISTS model_pricing (
      platform                       TEXT NOT NULL,
      model_id                       TEXT NOT NULL,
      -- USD per million tokens, integer micro-dollars (1 USD = 1_000_000)
      input_usd_per_million           INTEGER NOT NULL,
      output_usd_per_million          INTEGER NOT NULL,
      cached_input_usd_per_million    INTEGER NOT NULL DEFAULT 0,
      note                           TEXT,
      updated_at                     TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (platform, model_id)
    );

    ALTER TABLE requests ADD COLUMN usd_micros_charged INTEGER;
    ALTER TABLE requests ADD COLUMN usd_micros_cost    INTEGER;

    CREATE INDEX IF NOT EXISTS idx_requests_created_model
      ON requests(created_at, platform, model_id);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_requests_created_model;
    -- SQLite supports DROP COLUMN since 3.35; both columns were created nullable.
    ALTER TABLE requests DROP COLUMN usd_micros_cost;
    ALTER TABLE requests DROP COLUMN usd_micros_charged;
    DROP TABLE IF EXISTS model_pricing;
  `);
}
