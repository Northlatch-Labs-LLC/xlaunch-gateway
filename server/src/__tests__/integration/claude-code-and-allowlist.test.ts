import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { createCustomer, createCustomerSession, issueEmailVerification, verifyEmailToken } from '../../services/customer-auth.js';
import { balanceOf, postLedger, setBillingEnabled } from '../../services/billing.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let base: string;
let server: import('node:http').Server;
let upstreamCalls = 0;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  setBillingEnabled(true);
  const dashToken = mintDashboardToken('ops@example.com');
  app = createApp();
  server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
  const addr = server.address() as import('node:net').AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;

  const realFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : (url as Request).url;
    if (u.startsWith(base)) return realFetch(url as string, init);
    upstreamCalls++;
    const body = JSON.stringify({
      id: 'chatcmpl-cc-test',
      object: 'chat.completion',
      model: 'llama-3.1-8b-instant',
      choices: [{ index: 0, message: { role: 'assistant', content: 'READY' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const kr = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${dashToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'groq', key: 'gsk_claude_code_test', label: 'groq-cc' }),
  });
  if (kr.status !== 201) throw new Error(`provider key setup failed: ${kr.status}`);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await new Promise<void>(r => server.close(() => r()));
});

describe('Claude Code /v1/messages with customer sk-cp keys, allowlists & caps', () => {
  it('authenticates sk-cp key on /v1/messages, enforces claude-* allowlist, bills ledger, and enforces cap', async () => {
    const customer = createCustomer('claudecode@example.com', 'strong-password-1');
    const ver = issueEmailVerification(customer.id);
    if (!ver.ok) throw new Error('verification failed');
    verifyEmailToken(ver.verification.token);
    postLedger(customer.id, { kind: 'credit', usdMicros: 5_000_000, reason: 'starter' });
    const session = createCustomerSession(customer.id);

    const keyRes = await fetch(`${base}/customer-api/keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'claude-code-laptop',
        tokenCap: 700,
        capPeriod: 'month',
        allowedModels: ['claude-*'],
      }),
    });
    expect(keyRes.status).toBe(201);
    const created = await keyRes.json() as { id: number; key: string; allowedModels: string[]; tokenCap: number };
    expect(created.key).toMatch(/^sk-cp-/);
    expect(created.allowedModels).toEqual(['claude-*']);
    expect(created.tokenCap).toBe(700);

    // Non-Claude model & 'auto' must be refused 403 on OpenAI & Anthropic surfaces
    const blockedOpenAi = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(blockedOpenAi.status).toBe(403);
    expect(((await blockedOpenAi.json()) as { error: { code: string } }).error.code).toBe('model_not_allowed');

    const blockedAuto = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': created.key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(blockedAuto.status).toBe(403);

    // Filtered /v1/models reflects the allowlist
    const listRes = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${created.key}`, 'anthropic-version': '2023-06-01' },
    });
    expect(listRes.status).toBe(200);
    const listed = await listRes.json() as { data: Array<{ id: string }> };
    expect(listed.data.length).toBeGreaterThan(0);
    expect(listed.data.every(m => m.id.startsWith('claude-'))).toBe(true);

    // Valid Claude Code request succeeds, increments usage, debits customer balance
    const beforeCalls = upstreamCalls;
    const beforeBalance = balanceOf(customer.id);
    const okRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': created.key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Say READY' }],
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json() as { type: string; content: Array<{ text: string }>; usage: { input_tokens: number; output_tokens: number } };
    expect(okJson.type).toBe('message');
    expect(okJson.content[0].text).toBe('READY');
    expect(upstreamCalls).toBe(beforeCalls + 1);
    expect(balanceOf(customer.id)).toBeLessThan(beforeBalance);

    // 500 tokens spent < 700 cap -> next request pushes over cap (500+500=1000 >= 700), then 3rd is refused 429
    const secondRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': created.key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Again' }],
      }),
    });
    expect(secondRes.status).toBe(200);

    const thirdRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': created.key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Blocked' }],
      }),
    });
    expect(thirdRes.status).toBe(429);
    expect(thirdRes.headers.get('retry-after')).toBeTruthy();
    expect(upstreamCalls).toBe(beforeCalls + 2);

    // Ensure count_tokens also accepts sk-cp key
    const ctRes = await fetch(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'x-api-key': created.key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 32, messages: [{ role: 'user', content: 'hello world' }] }),
    });
    // Cap is already reached -> 429 on count_tokens as well, proving cap gate protects it
    expect(ctRes.status).toBe(429);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM billing_ledger WHERE customer_id = ? AND kind = ?').get(customer.id, 'debit')).toEqual({ n: 2 });
  });
});
