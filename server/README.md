# Xlaunch Gateway server

The server workspace is the gateway itself: one Express process that serves
the OpenAI-, Anthropic-, Responses-, Gemini- and Ollama-shaped inference
surfaces plus MCP, the dashboard API, the customer portal API, and the built
dashboard from `client/dist`. State lives in one SQLite file; provider keys
are AES-256-GCM encrypted at rest.

Deployment runs through Docker — see `docker/README.md` and, for a public
instance, `DEPLOY.md`. This document is the code-level map.

## Run

```bash
npm run dev -w server                 # tsx watch, alone
npm run dev                           # from the repo root: server + dashboard
npm run build -w server && npm start -w server   # compiled
```

Port 3001 by default; `PORT` and `HOST` override (`src/lib/config.ts:81-85`).
On hosts without IPv6 the default `::` bind falls back to `0.0.0.0` instead of
dying (`src/index.ts:126-138`). First boot with no dashboard account prints a
one-time setup code — see the root README.

## Boot order

`src/index.ts` runs, in order:

1. `.env` loads from the repo root, or `XLAUNCH_GATEWAY_ENV_PATH`.
2. Log redaction installs at module scope, before anything can print a
   provider key — users paste server output into bug reports
   (`src/index.ts:24-27`).
3. Config loads; if the DB file is missing, the encrypted backup restores.
4. `initDb()` connects SQLite and applies pending migrations. Exception: with
   `NODE_ENV=development` set explicitly, an uninitialised DB is refused with
   instructions instead (`src/db/index.ts:203-215`).
5. Declarative config from env applies; the response cache reloads from the
   DB; expired cooldowns are swept.
6. If no account exists, the one-time setup code is minted and logged.
7. The process listens, with keep-alive tuned to 75s/76s — above Caddy and
   nginx pool timeouts, so a proxy never writes into a socket this server just
   closed (`src/index.ts:112-122`).
8. Background services start: the key health checker, the cooldown probe, the
   read-only payment watcher, the DB backup pump, the backup scheduler,
   custom-model sync, and the wake detector that flushes pooled sockets and
   re-probes every key after host sleep.

## HTTP surface

Three auth zones on one port: dashboard sessions on `/api`, customer sessions
on `/customer-api`, and API keys on the inference surfaces.

| Surface | Prefix | Router | Mounted at |
| --- | --- | --- | --- |
| OpenAI chat/completions | `/v1` | `routes/proxy.ts` | `app.ts:307` |
| Anthropic Messages | `/v1` | `routes/anthropic.ts` | `app.ts:306` |
| OpenAI Responses | `/v1` | `routes/responses.ts` | `app.ts:309` |
| Gemini | `/v1beta` | `routes/gemini.ts` | `app.ts:313` |
| Ollama emulation | `/api/*` | `routes/ollama.ts` | `app.ts:209-213` |
| MCP | `/mcp` | `routes/mcp.ts` | `app.ts:321` |
| URL-token wrapper | `/v1/t/:token` | `routes/url-tokens.ts` | `app.ts:294-295` |
| Reference | `/v1/docs`, `/v1/openapi.json`, `/v1/providers` | `routes/docs.ts`, `routes/status.ts` | `app.ts:285,291` |
| Health | `/livez`, `/readyz`, `/api/ping` | `routes/status.ts`, inline | `app.ts:277,327` |

The dashboard API is fifteen `requireAuth`-gated routers under `/api`
(keys, models, billing, analytics, logs, backups, …). `/service-api` serves
machine-to-machine billing calls, gated by `XLAUNCH_BILLING_SERVICE_TOKEN` and
refused when the token is unset. `/livez` and `/readyz` are unauthenticated so
a load balancer can probe them.

Notes worth knowing:

- The CSP allows exactly one inline script — the dashboard's theme bootstrap —
  by hash, and the hash is test-pinned: editing the bootstrap in
  `client/index.html` fails the suite rather than silently breaking the CSP
  (`src/app.ts:54-58`).
- JSON body limits are two-tier. The LLM surfaces take
  `REQUEST_BODY_LIMIT_MB` (default 25MB) because inline images inflate base64
  payloads; everything else keeps 10MB (`src/app.ts:195-199`).
- Compression mounts after the API stack deliberately, so SSE streams are
  never buffered (`src/app.ts:341-347`).
- Per-IP rate limiters guard the inference surfaces (`PROXY_RATE_LIMIT_RPM`),
  all of `/api` (`ADMIN_RATE_LIMIT_RPM`), and key export tighter still.

## Routing and failover

- `model: "auto"` (or an omitted model) means the router picks; `fusion`
  triggers multi-model synthesis (`src/routes/proxy.ts:39-49`,
  `src/services/fusion.ts`).
- The router is a scoring engine, not round-robin: per-key reliability
  posterior, speed and intelligence scores, quota headroom, peak-hour and
  task-type adjusted weights (`src/services/router.ts`,
  `src/services/scoring.ts`).
- One shared fallback loop backs every chat dialect — cooldown selection, key
  benching, exhaustion responses — so `/v1/chat/completions`,
  `/v1/responses` and `/v1/messages` fail over identically
  (`src/lib/fallback-loop.ts:1-11`). A provider's `Retry-After` is honoured
  but clamped to 24 hours so a hostile value cannot bench a key forever.
- A five-minute health pass probes keys, the cooldown probe re-tests benched
  keys early, and wake-from-sleep detection re-probes everything immediately.

## Data

- SQLite through better-sqlite3, which is an optional dependency: where no
  native build is possible (Android/Termux) a `node:sqlite` adapter serves
  instead (`src/db/node-sqlite.ts`). Schema changes belong in migrations —
  see `src/db/README.md`. The model catalog ships as migration rows; add or
  retire models with a new forward migration, never by editing rows.
- Billing is integer micro-dollars with an append-only ledger; a customer's
  balance is a re-derivable cache of its running sum
  (`src/services/billing.ts:1-14`). Payments arrive by read-only on-chain
  polling (SUI, USDC); the gateway holds no private keys and cannot move
  funds.
- The response cache is off by default and, separately, writes to the DB only
  when persistence is enabled — caching responses in memory and persisting
  them to disk are different privacy decisions.

## Layout

| Directory | Contents |
| --- | --- |
| `src/routes/` | HTTP surfaces: the five wire dialects, MCP, the dashboard API |
| `src/services/` | Router, quotas and cooldowns, billing, health, cache, fusion, payments |
| `src/providers/` | Upstream adapters, one per platform family, on shared machinery in `base.ts` |
| `src/lib/` | Fallback loop, crypto, outbound proxy, timeouts, redaction, config |
| `src/middleware/` | Auth, rate limits, error handler |
| `src/db/` | SQLite access, migrations, catalog (`src/db/README.md`) |
| `src/docs/` | The `/v1/docs` viewer and OpenAPI spec, shipped as `.ts` modules so all three build targets (tsc, tsx, desktop esbuild bundle) serve them unchanged |
| `src/scripts/` | `rotate-encryption-key`, `routing-sim`, `test-all-models` |
| `src/__tests__/` | 247 test files |

## Tests

```bash
npm test -w server
```

Vitest in the node environment, one file at a time in forked processes,
because the tests share SQLite fixtures and env state. `npm run
test:coverage` adds coverage; `npm run test:migrations` runs the DB roundtrip
test alone. Migrations auto-run inside `initDb()`, so every test database
starts with the full schema.

## Environment variables

Every variable is documented in the root `.env.example`, and the server diffs
its live `.env` against that file at boot, warning about unknown or missing
keys (`src/lib/env-drift.ts`) — so the example file is the contract, not
optional documentation. `CLIENT_DIST` relocates the built dashboard directory
(used by embedders); `NODE_ENV=development` changes the migration behaviour
described above.

## Known dead switches

- Model unification is always on. The old on/off toggle is accepted for
  backward compatibility and ignored; nothing un-unifies a model
  (`src/services/model-groups.ts:85-94`).
