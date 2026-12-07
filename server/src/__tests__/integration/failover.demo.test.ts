import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

/**
 * DEMO — "Recover from a provider rate limit."
 *
 * Two provider keys back one model. The provider answers the FIRST key with
 * 429. The fallback loop fails over to the healthy sibling and the customer's
 * request still returns 200, with the attempt recorded on the response. The
 * customer never sees the 429.
 */
let app: Express, base: string, dashToken: string, server: import('node:http').Server;
const seen: string[] = [];
beforeAll(async () => {
  initDb(':memory:');
  dashToken = mintDashboardToken('demo2@example.com');
  app = createApp();
  server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as import('node:net').AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  const realFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : (url as Request).url;
    if (u.startsWith(base)) return realFetch(url as string, init);
    const h = new Headers((init as RequestInit | undefined)?.headers);
    const key = h.get('authorization') ?? '';
    seen.push(key);
    // Key A is rate-limited; key B serves.
    if (key.includes('demo_key_A')) return new Response(JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_error' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
    const body = JSON.stringify({ id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok from B' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  });
});
afterAll(async () => { vi.restoreAllMocks(); await new Promise<void>(r => server.close(() => r())); });

describe('demo: failover on provider 429', () => {
  it('serves the customer from the healthy sibling key when the first key is rate-limited', async () => {
    const admin = { Authorization: `Bearer ${dashToken}`, 'Content-Type': 'application/json' };
    for (const k of ['gsk_demo_key_A', 'gsk_demo_key_B']) {
      const r = await fetch(`${base}/api/keys`, { method: 'POST', headers: admin, body: JSON.stringify({ platform: 'groq', key: k, label: k }) });
      if (r.status !== 201) throw new Error(`provider key ${k} failed ${r.status}: ${await r.text()}`);
    }
    const cr = await fetch(`${base}/api/client-profiles`, { method: 'POST', headers: admin, body: JSON.stringify({ name: 'demo-failover' }) });
    const { key } = await cr.json() as { key: string };
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'hi' }] }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0].message.content).toBe('ok from B');
    // The provider saw the rate-limited key first, then the healthy sibling.
    expect(seen.some(k => k.includes('demo_key_A'))).toBe(true);
    expect(seen.some(k => k.includes('demo_key_B'))).toBe(true);
    expect(seen.findIndex(k => k.includes('demo_key_A'))).toBeLessThan(seen.findIndex(k => k.includes('demo_key_B')));
  });
});
