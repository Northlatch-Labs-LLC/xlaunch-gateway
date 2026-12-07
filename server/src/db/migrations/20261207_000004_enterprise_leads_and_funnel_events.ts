// Migration: enterprise evaluation leads and privacy-safe funnel analytics events
// Created: 2026-12-07
//
// DOWN: reversible
//
// Stores inbound technical evaluation / Team Pilot requests from
// /enterprise and /contact-sales, plus privacy-safe funnel event counts
// (zero PII, zero API keys, zero prompts).

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE evaluation_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      company TEXT NOT NULL,
      workload TEXT NOT NULL,
      current_providers TEXT,
      expected_volume TEXT,
      deployment_constraints TEXT,
      timing TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      referrer TEXT,
      page_path TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_evaluation_leads_created_at ON evaluation_leads(created_at DESC);

    CREATE TABLE funnel_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_name TEXT NOT NULL,
      page_path TEXT,
      cta_location TEXT,
      integration_type TEXT,
      error_category TEXT,
      utm_source TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_funnel_events_name_created ON funnel_events(event_name, created_at DESC);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_funnel_events_name_created;
    DROP TABLE IF EXISTS funnel_events;
    DROP INDEX IF EXISTS idx_evaluation_leads_created_at;
    DROP TABLE IF EXISTS evaluation_leads;
  `);
}
