import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

/**
 * DEMO — "Stop a runaway agent at its budget."
 *
 * A key is issued with a 1,000-token cap through the real route. The first
 * request fits and is served; the second is refused with the exact 429 a
 * customer's agent sees, and a Retry-After the client can honour. No
 * per-key configuration beyond the cap; the upstream is a stub that reports
 * what a provider would. This is the test behind the homepage claim.
 */
let app: Express, base: string, dashToken: string, server: import('node:http').Server;
let upstream = 0;
beforeAll(async () => {
  initDb(':memory:');
  dashToken = mintDashboardToken('demo@example.com');
  app = createApp();
  server = app.listen(0, '127.0.0.1');
  if (!server.listerving && !server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as import('node:net').AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  // A provider that streams a reply and reports 600 tokens per request.
  const realFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    // Only the PROVIDER call is stubbed; the test's own calls to the local app pass through.
    const u = typeof url === 'string' ? url : (url as Request).url;
    if (u.startsWith(base)) return realFetch(url as string, init);
    upstream++;
    const body = JSON.stringify({ id: 'x', object: 'chat.completion', model: 'llama-3.1-8b-instant', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 } });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  });
});
afterAll(async () => { vi.restoreAllMocks(); await new Promise<void>(r => server.close(() => r())); });

describe('demo: budget stop', () => {
  it('serves within the cap, then refuses the next request with 429 and Retry-After', async () => {
    const admin = { Authorization: `Bearer ${dashToken}`, 'Content-Type': 'application/json' };
    // A provider key gives the router a route; the stubbed upstream answers the call.
    const kr = await fetch(`${base}/api/keys`, { method: 'POST', headers: admin, body: JSON.stringify({ platform: 'groq', key: 'gsk_demo_key', label: 'demo' }) });
    if (kr.status !== 201) throw new Error(`provider key failed ${kr.status}: ${await kr.text()}`);
    const cr = await fetch(`${base}/api/client-profiles`, { method: 'POST', headers: admin, body: JSON.stringify({ name: 'demo-capped', tokenCap: 1_000, capPeriod: 'month' }) });
    const created = await cr.json() as { key: string; error?: unknown };
    if (!created.key) throw new Error(`create failed ${cr.status}: ${JSON.stringify(created)}`);
    expect(created.key).toMatch(/^sk-/);
    const chat = (key: string) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'hi' }] }) });

    // 600 tokens per call against a 1,000 cap: the first is served, the second
    // crosses the cap and is refused. Keep going until refused (bounded).
    let served = 0, refused: Response | undefined;
    for (let i = 0; i < 6; i++) {
      const r = await chat(created.key);
      if (r.status === 200) { served++; continue; }
      refused = r; break;
    }
    expect(served).toBeGreaterThanOrEqual(1);
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get('retry-after')).toBeTruthy();
    const err = (await refused!.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe('client_profile_cap_reached');
    expect(err.error.message).toMatch(/of 1000 tokens/);
    // Every refusal after the cap never reached the provider: a spent key costs nothing.
    expect(upstream).toBe(served);
  });
});
