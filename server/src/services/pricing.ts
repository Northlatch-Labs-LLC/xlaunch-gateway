import { getDb } from '../db/index.js';
import { FALLBACK_INPUT_PER_M, FALLBACK_OUTPUT_PER_M } from '../db/model-pricing.js';
import { USD, usdPerMillionTokens } from './billing.js';

/**
 * Route economics: what a request EARNS and what it COSTS, per model.
 *
 * Charge side: `model_pricing` (per platform/model, operator-set). A model with
 * no row bills at the legacy flat operator rate, so nothing changes price until
 * an operator lists it.
 * Cost side: `models.paid_input_per_m / paid_output_per_m`, the OpenRouter
 * snapshot refreshed on boot (db/model-pricing.ts). Margin = charge - cost.
 *
 * All rates are USD per million tokens held as micro-dollars (USD = 1e6), so
 * micros-per-token = rate_micros / 1e6 and integer math stays exact.
 */
export interface PricedTokens {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export interface RouteEconomics {
  /** What the customer is charged, micro-dollars. */
  chargedMicros: number;
  /** What the upstream provider charges Xlaunch, micro-dollars. */
  costMicros: number;
  /** True when a model_pricing row existed; false when the flat rate applied. */
  perModel: boolean;
}

interface ModelPricingRow {
  input_usd_per_million: number;
  output_usd_per_million: number;
  cached_input_usd_per_million: number;
}

interface UpstreamRow {
  paid_input_per_m: number | null;
  paid_output_per_m: number | null;
}

/**
 * Micro-dollars for `tokens` at a rate given in MICRO-dollars per million
 * tokens (the unit model_pricing stores), rounded up so a request never bills
 * under. micros = tokens x microsPerMillion / 1e6.
 */
function microsFor(tokens: number, microsPerMillion: number): number {
  if (tokens <= 0 || microsPerMillion <= 0) return 0
  return Math.ceil((tokens * microsPerMillion) / 1_000_000)
}

function chargeRow(platform: string, modelId: string): ModelPricingRow | undefined {
  return getDb()
    .prepare('SELECT input_usd_per_million, output_usd_per_million, cached_input_usd_per_million FROM model_pricing WHERE platform = ? AND model_id = ?')
    .get(platform, modelId) as ModelPricingRow | undefined
}

function upstreamRow(platform: string, modelId: string): UpstreamRow | undefined {
  return getDb()
    .prepare('SELECT paid_input_per_m, paid_output_per_m FROM models WHERE platform = ? AND model_id = ?')
    .get(platform, modelId) as UpstreamRow | undefined
}

/**
 * Price one request: charge and cost, by model.
 * @param platform - the provider platform the request was routed to.
 * @param modelId - the model that served it.
 * @param tokens - billed token counts.
 * @returns charge, cost and whether a per-model rate applied.
 */
export function priceRoute(platform: string, modelId: string, tokens: PricedTokens): RouteEconomics {
  const row = chargeRow(platform, modelId)
  let chargedMicros: number
  let perModel = true
  if (row !== undefined) {
    const cached = Math.max(0, tokens.cachedInputTokens ?? 0)
    const billableInput = Math.max(0, tokens.inputTokens - cached)
    chargedMicros = microsFor(billableInput, row.input_usd_per_million)
      + microsFor(Math.max(0, tokens.outputTokens), row.output_usd_per_million)
      + microsFor(cached, row.cached_input_usd_per_million)
  } else {
    // No per-model rate: the legacy flat operator rate, unchanged behaviour.
    perModel = false
    const flat = Math.round(usdPerMillionTokens() * USD)
    chargedMicros = microsFor(Math.max(0, tokens.inputTokens), flat) + microsFor(Math.max(0, tokens.outputTokens), flat)
  }

  const up = upstreamRow(platform, modelId)
  const inRate = Math.round((up?.paid_input_per_m ?? FALLBACK_INPUT_PER_M) * USD)
  const outRate = Math.round((up?.paid_output_per_m ?? FALLBACK_OUTPUT_PER_M) * USD)
  const costMicros = microsFor(Math.max(0, tokens.inputTokens), inRate) + microsFor(Math.max(0, tokens.outputTokens), outRate)

  return { chargedMicros, costMicros, perModel }
}

/**
 * List or set the charge side for one model. Rates are USD per million tokens,
 * stored as micro-dollars per million (microsFor works in that unit).
 * @returns nothing; the row is upserted.
 */
export function setModelPricing(platform: string, modelId: string, inputPerM: number, outputPerM: number, cachedPerM = 0, note?: string): void {
  getDb().prepare(`
    INSERT INTO model_pricing (platform, model_id, input_usd_per_million, output_usd_per_million, cached_input_usd_per_million, note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(platform, model_id) DO UPDATE SET
      input_usd_per_million = excluded.input_usd_per_million,
      output_usd_per_million = excluded.output_usd_per_million,
      cached_input_usd_per_million = excluded.cached_input_usd_per_million,
      note = excluded.note,
      updated_at = excluded.updated_at
  `).run(platform, modelId, Math.round(inputPerM * USD), Math.round(outputPerM * USD), Math.round(cachedPerM * USD), note ?? null)
}
