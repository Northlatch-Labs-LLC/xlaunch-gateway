import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { USD, setUsdPerMillionTokens } from '../../services/billing.js';
import { priceRoute, setModelPricing } from '../../services/pricing.js';

/**
 * Route economics. The gateway billed every model at one flat rate and never
 * recorded what the provider charged, so margin per route was uncomputable and
 * a frontier model could silently sell below cost. These pin the contract:
 * charge comes from model_pricing when listed (flat rate otherwise), cost comes
 * from models.paid_* (the OpenRouter snapshot), and both are in micro-dollars.
 */
const M = 1_000_000;
function seedModel(platform: string, modelId: string, inPerM: number, outPerM: number): void {
  getDb().prepare(`
    INSERT OR REPLACE INTO models
      (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget,
       enabled, supports_vision, supports_tools, source, endpoint_scope, paid_input_per_m, paid_output_per_m)
    VALUES (?, ?, ?, 1, 1, 'small', '0', 1, 0, 0, 'test', 'public', ?, ?)
  `).run(platform, modelId, modelId, inPerM, outPerM);
}

beforeEach(() => {
  initDb(':memory:');
  setUsdPerMillionTokens(2);
});
afterEach(() => { initDb(':memory:'); });

describe('priceRoute', () => {
  it('charges a LISTED model at its per-model rate and costs at the upstream snapshot', () => {
    seedModel('groq', 'openai/gpt-oss-120b', 0.039, 0.18);
    setModelPricing('groq', 'openai/gpt-oss-120b', 0.039 * 1.4, 0.18 * 1.4);
    const e = priceRoute('groq', 'openai/gpt-oss-120b', { inputTokens: M, outputTokens: 250_000 });
    expect(e.perModel).toBe(true);
    // 1M x $0.0546 + 250k x $0.252
    expect(e.chargedMicros).toBe(Math.ceil(0.039 * 1.4 * USD) + Math.ceil(0.25 * 0.18 * 1.4 * USD));
    // 1M x $0.039 + 250k x $0.18 = $0.084
    expect(e.costMicros).toBe(0.039 * USD + Math.ceil(0.25 * 0.18 * USD));
    expect(e.chargedMicros - e.costMicros).toBeGreaterThan(0);
  });

  it('falls back to the flat operator rate for an UNLISTED model, unchanged behaviour', () => {
    seedModel('anthropic', 'claude-sonnet-4-5', 3, 15);
    const e = priceRoute('anthropic', 'claude-sonnet-4-5', { inputTokens: M, outputTokens: 250_000 });
    expect(e.perModel).toBe(false);
    expect(e.chargedMicros).toBe(2 * USD + Math.ceil(0.25 * 2 * USD)); // $2.50
    expect(e.costMicros).toBe(3 * USD + Math.ceil(0.25 * 15 * USD));   // $6.75 -> a LOSS at $2/1M
    expect(e.chargedMicros - e.costMicros).toBeLessThan(0);
  });

  it('bills cached input at the cached rate, not the full input rate', () => {
    seedModel('groq', 'openai/gpt-oss-120b', 0.039, 0.18);
    setModelPricing('groq', 'openai/gpt-oss-120b', 0.05, 0.25, 0.005);
    const full = priceRoute('groq', 'openai/gpt-oss-120b', { inputTokens: M, outputTokens: 0 });
    const cached = priceRoute('groq', 'openai/gpt-oss-120b', { inputTokens: M, outputTokens: 0, cachedInputTokens: 800_000 });
    expect(cached.chargedMicros).toBeLessThan(full.chargedMicros);
    // 200k x 50000 micros/M + 800k x 5000 micros/M, integer math (the function
    // works in micros-per-million, never floats).
    expect(cached.chargedMicros).toBe(Math.ceil((200_000 * 50_000) / 1_000_000) + Math.ceil((800_000 * 5_000) / 1_000_000));
    expect(cached.chargedMicros).toBe(14_000);
  });

  it('uses the fallback upstream rate when the model is absent from the snapshot', () => {
    const e = priceRoute('unknown', 'mystery-model', { inputTokens: M, outputTokens: 0 });
    expect(e.costMicros).toBeGreaterThan(0); // FALLBACK_INPUT_PER_M, never free
    expect(e.perModel).toBe(false);
  });
});

describe('pricing mode', () => {
  it('markup mode bills an UNLISTED model at upstream x markup instead of the flat rate', async () => {
    const { setPricingMode, setPricingMarkup } = await import('../../services/pricing.js');
    seedModel('anthropic', 'claude-sonnet-4-5', 3, 15);
    setPricingMarkup(1.4);
    setPricingMode('flat');
    const flat = priceRoute('anthropic', 'claude-sonnet-4-5', { inputTokens: M, outputTokens: 0 });
    expect(flat.chargedMicros).toBe(2 * USD); // $2 flat, below the $3 upstream
    setPricingMode('markup');
    const m = priceRoute('anthropic', 'claude-sonnet-4-5', { inputTokens: M, outputTokens: 0 });
    expect(m.perModel).toBe(true);
    expect(m.chargedMicros).toBe(Math.round(3 * 1.4 * USD)); // $4.20
    expect(m.chargedMicros - m.costMicros).toBeGreaterThan(0);
  });

  it('seedModelPricingFromUpstream fills unlisted models, keeps hand-set rates, and is idempotent', async () => {
    const { setModelPricing: set, seedModelPricingFromUpstream } = await import('../../services/pricing.js');
    seedModel('groq', 'a', 0.1, 0.2);
    seedModel('groq', 'b', 0.5, 1.0);
    set('groq', 'b', 9, 9); // operator hand-set: must survive
    // The in-memory DB carries the real snapshot's models, so seed once to a
    // known full state, then prove the invariants relative to that.
    const first = seedModelPricingFromUpstream(2);
    expect(first).toBeGreaterThan(0);
    expect(seedModelPricingFromUpstream(2)).toBe(0); // idempotent: nothing left unlisted
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM model_pricing').get() as { n: number };
    expect(rows.n).toBe(first + 1); // + the hand-set 'b'
    expect(priceRoute('groq', 'a', { inputTokens: M, outputTokens: 0 }).chargedMicros).toBe(200_000);
    expect(priceRoute('groq', 'b', { inputTokens: M, outputTokens: 0 }).chargedMicros).toBe(9 * USD);
  });
});
