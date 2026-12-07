// Migration: customer key model allowlists, low-balance alert threshold & webhook URL
// Created: 2026-12-07
//
// DOWN: reversible
//
// Adds:
// - client_profiles.allowed_models: optional JSON array of permitted model ids/patterns
// - customers.low_balance_alert_micros: optional threshold in micro-dollars for low-balance webhook alerts
// - customers.alert_webhook_url: optional HTTPS webhook URL for low-balance notifications

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    ALTER TABLE client_profiles ADD COLUMN allowed_models TEXT;
    ALTER TABLE customers ADD COLUMN low_balance_alert_micros INTEGER;
    ALTER TABLE customers ADD COLUMN alert_webhook_url TEXT;
  `);
}

export function down(db: Db): void {
  db.exec(`
    ALTER TABLE customers DROP COLUMN alert_webhook_url;
    ALTER TABLE customers DROP COLUMN low_balance_alert_micros;
    ALTER TABLE client_profiles DROP COLUMN allowed_models;
  `);
}
