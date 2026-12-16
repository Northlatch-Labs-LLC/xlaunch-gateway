import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let base: string;
let dashToken: string;
let server: http.Server;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  dashToken = mintDashboardToken('contact@northlatch.tech');
  app = createApp();
  server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as import('node:net').AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
});

describe('enterprise evaluation leads and privacy-safe funnel events', () => {
  it('validates, stores, and lists evaluation leads while rejecting honeypot spam', async () => {
    const invalid = await fetch(`${base}/customer-api/evaluation-leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', email: 'not-an-email', company: '', workload: 'short' }),
    });
    expect(invalid.status).toBe(400);

    const spam = await fetch(`${base}/customer-api/evaluation-leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bot',
        email: 'bot@example.com',
        company: 'Spam Corp',
        workload: 'Automated spam workload submission.',
        website: 'https://spam.invalid',
      }),
    });
    expect(spam.status).toBe(400);

    const okRes = await fetch(`${base}/customer-api/evaluation-leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jordan Rivera',
        email: 'JORDAN@Acme.example',
        company: 'Acme Robotics',
        workload: 'Need scoped budgets and failover across Anthropic and OpenAI for CI code review.',
        currentProviders: 'OpenAI, Anthropic',
        expectedVolume: '50M tokens/mo',
        deploymentConstraints: 'Hosted US or Docker',
        timing: 'This month',
        utmSource: 'github',
        utmMedium: 'readme',
        utmCampaign: 'enterprise-pilot',
        pagePath: '/contact-sales',
      }),
    });
    expect(okRes.status).toBe(201);
    const created = await okRes.json() as { id: number; reference: string; createdAt: string };
    expect(created.reference).toBe('EVAL-0001');

    // Admin list requires dashboard session
    const unauth = await fetch(`${base}/api/billing/evaluation-leads`);
    expect(unauth.status).toBe(401);

    const adminRes = await fetch(`${base}/api/billing/evaluation-leads`, {
      headers: { Authorization: `Bearer ${dashToken}` },
    });
    expect(adminRes.status).toBe(200);
    const leads = await adminRes.json() as Array<{ reference: string; email: string; company: string; utmSource: string }>;
    expect(leads.length).toBe(1);
    expect(leads[0].reference).toBe('EVAL-0001');
    expect(leads[0].email).toBe('jordan@acme.example');
    expect(leads[0].company).toBe('Acme Robotics');
    expect(leads[0].utmSource).toBe('github');
  });

  it('accepts allowlisted funnel events, scrubs secret/email-like strings, and summarizes counts', async () => {
    const bad = await fetch(`${base}/customer-api/funnel-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'not_a_real_event' }),
    });
    expect(bad.status).toBe(400);

    const good1 = await fetch(`${base}/customer-api/funnel-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'cta_clicked',
        pagePath: '/',
        ctaLocation: 'hero_start_building',
        integrationType: 'sk-cp-should-not-be-stored',
        utmSource: 'user@example.com',
      }),
    });
    expect(good1.status).toBe(202);

    const good2 = await fetch(`${base}/customer-api/funnel-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'pricing_viewed',
        pagePath: '/pricing',
      }),
    });
    expect(good2.status).toBe(202);

    const row = getDb().prepare('SELECT integration_type, utm_source FROM funnel_events WHERE event_name = ?').get('cta_clicked') as {
      integration_type: string;
      utm_source: string;
    };
    expect(row.integration_type).toBe('[redacted]');
    expect(row.utm_source).toBe('[redacted]');

    const summaryRes = await fetch(`${base}/api/billing/funnel-summary`, {
      headers: { Authorization: `Bearer ${dashToken}` },
    });
    expect(summaryRes.status).toBe(200);
    const summary = await summaryRes.json() as { events: Array<{ event: string; count: number }> };
    expect(summary.events).toEqual([
      { event: 'cta_clicked', count: 1 },
      { event: 'pricing_viewed', count: 1 },
    ]);
  });
});
