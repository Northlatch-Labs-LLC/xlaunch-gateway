// Contribution margin by route (platform/model), from the request log.
//
// Usage: tsx src/scripts/route-economics.ts [days=30]
//
// Reads requests.usd_micros_charged / usd_micros_cost — the figures recorded
// per request by lib/request-log.ts — so the report is a GROUP BY over rows
// that were priced at serve time, never a reconstruction from today's rates.
// Rows served before this column existed are excluded (NULL), not guessed.
import { initDb, getDb } from '../db/index.js';
import { USD } from '../services/billing.js';

initDb();
const days = Number.parseInt(process.argv[2] ?? '30', 10)
const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ')

interface Row {
  platform: string
  model_id: string
  requests: number
  input_tokens: number
  output_tokens: number
  charged: number | null
  cost: number | null
}

const rows = getDb().prepare(`
  SELECT platform, model_id,
    COUNT(*)                                   AS requests,
    SUM(input_tokens)                          AS input_tokens,
    SUM(output_tokens)                         AS output_tokens,
    SUM(usd_micros_charged)                    AS charged,
    SUM(usd_micros_cost)                       AS cost
  FROM requests
  WHERE created_at >= ? AND usd_micros_charged IS NOT NULL
  GROUP BY platform, model_id
  ORDER BY charged DESC
`).all(since) as Row[]

const usd = (m: number | null): string => (m === null ? '   -  ' : (m / USD).toFixed(4).padStart(8))
const pct = (c: number, r: number): string => (r > 0 ? `${((c / r) * 100).toFixed(1)}%` : '  -  ').padStart(7)

console.log(`\nRoute economics — last ${days} day(s), since ${since}\n`)
console.log('platform    model                                   reqs     tokens      rev$      cost$    margin   status')
console.log('-'.repeat(118))
let tReq = 0, tRev = 0, tCost = 0
let lossMakers = 0
for (const r of rows) {
  const rev = r.charged ?? 0
  const cost = r.cost ?? 0
  const margin = rev - cost
  const status = rev === 0 ? 'FREE' : margin < 0 ? 'LOSS' : 'ok'
  if (margin < 0 && rev > 0) lossMakers++
  tReq += r.requests; tRev += rev; tCost += cost
  console.log(
    r.platform.padEnd(11),
    r.model_id.slice(0, 40).padEnd(40),
    String(r.requests).padStart(6),
    String(r.input_tokens + r.output_tokens).padStart(10),
    usd(rev), usd(cost), usd(margin), pct(margin, rev), status,
  )
}
console.log('-'.repeat(118))
console.log(`${'TOTAL'.padEnd(52)}${String(tReq).padStart(6)}${''.padStart(10)}${usd(tRev)}${usd(tCost)}${usd(tRev - tCost)}${pct(tRev - tCost, tRev)}`)
console.log(`\nContribution: $${(tRev / USD).toFixed(2)} revenue - $${(tCost / USD).toFixed(2)} upstream = $${((tRev - tCost) / USD).toFixed(2)} (${((tRev - tCost) / (tRev || 1) * 100).toFixed(1)}%)`)
if (lossMakers > 0) {
  console.log(`\n!! ${lossMakers} loss-making route(s). Fix pricing or disable the model before scaling spend.`)
  process.exitCode = 2
}
const unpriced = getDb().prepare(`SELECT COUNT(*) AS n FROM requests WHERE created_at >= ? AND usd_micros_charged IS NULL`).get(since) as { n: number }
if (unpriced.n > 0) console.log(`\n(${unpriced.n} request(s) in range predate per-request pricing and are excluded.)`)
