# Deploying Xlaunch Gateway

Handover document for whoever installs this on a server. Written for Ubuntu
x86_64 on a cloud VM with Docker, which is the target it was built against.

The gateway is a single Node process plus a SQLite file. It serves three
surfaces from one port:

| Path | Who | Auth |
|---|---|---|
| `/` | The operator | Dashboard session (email + password) |
| `/portal` | Customers | Their own account, separate session |
| `/v1`, `/v1beta`, `/api/chat`, `/mcp` | Applications | A gateway API key |

---

## 1. Before you start

You need:

- A server with Docker and Docker Compose.
- A domain pointing at it, and a TLS terminator in front. **The gateway speaks
  plain HTTP and has no TLS of its own.** Put Caddy, nginx or a load balancer
  ahead of it. Do not expose port 3001 directly.
- A 64-character hex encryption key: `openssl rand -hex 32`.

---

## 2. Configure

Copy `.env.example` to `.env` and set at minimum:

```
ENCRYPTION_KEY=<64 hex characters>
PORT=3001
PUBLIC_URL=https://gateway.xlaunch.work
HOST_BIND=127.0.0.1
TRUST_PROXY=1
DASHBOARD_ORIGINS=https://gateway.yourdomain.com
```

`ENCRYPTION_KEY` encrypts provider keys at rest. **If it is lost, every stored
provider key becomes unreadable.** Back it up separately from the database.

`HOST_BIND` in `docker-compose.yml` decides what the published port binds to.
It defaults to `127.0.0.1`, which is correct when a reverse proxy on the same
host reaches it. Only set `0.0.0.0` if something off-box must reach the
container directly, and firewall it if you do.

Note the server process itself defaults to binding all interfaces
(`HOST` unset means `::`). Inside a container that is fine because Docker
controls what is published; running it bare on a host without a firewall is
not.

---

## 3. Run

```bash
docker compose up -d --build
docker compose logs -f
```

First boot prints a one-time setup code. You need it to create the first
operator account from anywhere other than the server itself:

```bash
docker compose logs | grep "setup code"
```

Then open `https://gateway.yourdomain.com`, enter the code, and create the
operator login.

The database lives in the `xlaunch-gateway-data` volume, mounted at
`/app/server/data`. Back that volume up. It holds provider keys, customer
accounts, balances and the payment ledger.

---

## 4. First-run checklist in the dashboard

1. **Keys → Providers.** Add at least one LLM provider key.
2. **Keys → Unified API key.** Copy it if any of your own tools will call the
   gateway directly.
3. **Keys → Customers.** Everything billing lives here:
   - *Pricing* — switch billing on and set USD per million tokens. Leave it off
     and the gateway serves without charging anyone.
   - *Payments* — set your treasury addresses and switch the watcher on.
   - *Customers* — the roster, balances, manual credit adjustments.
   - *Payments received* — transfers seen on chain, including ones from
     unregistered senders.

---

## 5. Crypto payments

Receiving only. **The gateway holds no private key and cannot move funds.** It
polls both chains read-only every sixty seconds and credits accounts.

| Asset | Chain | Interface |
|---|---|---|
| SUI | Sui mainnet | GraphQL — `https://graphql.mainnet.sui.io/graphql` |
| USDC | Base, Ethereum, or Both | JSON-RPC `eth_getLogs` against your RPC URL(s) |

Sui's JSON-RPC was disabled on Foundation mainnet nodes in July 2026, so the
GraphQL interface is the only supported one. The public endpoint is rate
limited; point `Sui GraphQL endpoint` at a dedicated one for production.

For USDC you must supply an EVM RPC URL — there is no usable default. Any
provider works. The USDC contract defaults to the canonical one for the chain.

**Matching is by sender.** A customer registers the wallet they will pay from,
in their portal — and has to prove it owns the address first, by signing a
one-time challenge with the wallet's own key. A transfer from an unregistered
wallet is recorded with status `unmatched` and credits nobody, so watch that
list. A transfer whose **sender is a treasury address** (or an address on the
`WALLET_BLOCKLIST` env var) is likewise recorded as `unmatched` and never
credited: money moving across the treasury by its owner is not a customer
payment, however the rows are labelled.

USDC credits one-to-one with dollars. SUI needs a rate you set by hand in
*Pricing*; a rate of zero records SUI payments without crediting them, which is
deliberate — the alternative is guessing a price for real money.

Crediting is idempotent on `(chain, tx_hash)`. A re-scan, an overlapping poll
or a restart cannot double-credit.

### Xlaunch treasury addresses

Set these in the dashboard under *Billing* on first run. They are the company
revenue wallet, read from the live production gateway on 19 Sep 2026 and
matching the `revenue` alias in the owner's Sui client:

| Setting | Value |
|---|---|
| Sui treasury | `0x8539945639191e1749b60c1cd56ada185569b69b1ca7a9e5d6c7915d60c06084` |
| EVM treasury (USDC) | `0xeb67af9e11c581690b056b278538e7aecc655017` |
| EVM chain | `base` |

**These are the same addresses another Northlatch gateway receives on**, by the
owner's decision. Two consequences follow from matching by sender, and whoever
operates this instance should know both:

- Each gateway sees every transfer into the shared address. A payment from a
  wallet registered only on the other gateway is recorded here as `unmatched`.
  That is expected, not lost money: check the other gateway before chasing it.
- A customer who registers the same sending wallet on both gateways is
  credited on both for one payment. `(chain, tx_hash)` makes crediting
  idempotent inside one gateway, not across two.

Select **Base + Ethereum** in *Billing -> EVM chain* and provide an Ethereum Mainnet RPC URL alongside your Base RPC URL to watch USDC deposits on both networks simultaneously with independent block cursors.

### Public customer gateway deployment (`gateway.xlaunch.work`)

Set `DISABLE_ADMIN_SURFACE=true` in `.env` on public multi-tenant deployments so `/api/auth/*` and all `/api/*` operator dashboard routes return `404` in-process (layered behind your Traefik path/IP allowlist) while keeping `/customer-api/*`, `/webhooks/nowpayments`, `/v1*`, `/v1beta*`, `/mcp*`, Ollama wire endpoints, and `/api/ping` active.

### Hosted checkout with NOWPayments.io (300+ coins + Sandbox test mode)

The customer portal also supports hosted crypto invoices via NOWPayments.io:

- Set `NOWPAYMENTS_API_KEY` and `NOWPAYMENTS_IPN_SECRET` in `.env` (and set `PUBLIC_URL` so the gateway advertises `https://<host>/webhooks/nowpayments` as the IPN callback).
- IPN callbacks are verified with HMAC-SHA512 (`x-nowpayments-sig`) over alphabetically sorted JSON and credited atomically on `payment_status === 'finished'` via `UNIQUE(chain, tx_hash)`.
- To exercise test payments in staging or local development, set `NOWPAYMENTS_SANDBOX=true` (or toggle **Sandbox test mode** under *Keys → Billing*). Sandbox mode routes API calls to `https://api-sandbox.nowpayments.io/v1` when a sandbox API key is set and unlocks the portal's one-click **Simulate Instant Test Payment** flow, which is strictly refused (`403`) in production mode.

---

## 6. What limits a customer

Two independent controls, both enforced before any provider is called:

- **Balance.** Zero or below gives `402` with code `account_balance_exhausted`.
- **Token cap.** Per key, refilling daily, monthly, or never. Reaching it gives
  `429` with code `client_profile_cap_reached`.

Usage is charged on successes, on errors that produced tokens, and on streams
the client abandoned mid-answer. Anything the provider generated is billed,
because it was spent.

---

## 7. Upgrading

```bash
git pull
docker compose up -d --build
```

Database migrations run automatically at boot and are additive. Take a copy of
the data volume first anyway.

---

## 8. Operational notes

- **Health:** `GET /livez` and `GET /readyz`. The container has a healthcheck on
  `/api/ping`.
- **Logs:** `docker compose logs -f`, and the dashboard has a log viewer.
- **Backups:** the data volume is the whole state. The dashboard also has an
  encrypted backup feature under Keys.
- **Rate limits:** per-IP limiters guard both `/api` and `/v1`. Tune with
  `PROXY_RATE_LIMIT_RPM` and `ADMIN_RATE_LIMIT_RPM`.
- **Node:** the image pins Node 20, which satisfies the workspace's
  `>=20.18.0 <25.0.0`.

---

## 9. Known gaps

Be explicit with whoever operates this:

- No TLS in the process. A reverse proxy is mandatory.
- No invoicing or receipts. The ledger is the record; nothing generates a PDF.
- **Customer accounts ride on email.** Keys, wallets and the password-reset
  flow all wait on a mailed verification or reset link. When no mail transport
  is configured (`RESEND_API_KEY` or `SMTP_*`, plus `SMTP_FROM`) or
  `XLAUNCH_PORTAL_URL` is unset, customer **signup answers `503` and creates
  no account** — a gateway that cannot mail cannot onboard, and it says so
  rather than signing people up to an account that opens nothing. With mail
  configured, signup creates the account unverified and responds `201` with
  `verificationRequired: true` and **no session token**; the customer signs in
  after following the mailed link. Configure both before pointing customers at
  the portal. A customer who forgets their password needs operator help only
  while mail is unconfigured.
- **Customer logins lock out**: 5 failed attempts per email+IP stop that pair
  for 15 minutes. The locked answer is byte-identical to a wrong-password
  answer, so lock state cannot be probed from outside. The admin dashboard has
  the same limiter on its own login.
- The SUI/USD rate is manual. There is no price feed.
- Payment settlement is as fast as the poll, so up to sixty seconds.

## The database volume is the deployment's invariant

The platform's deploy generator mounts a **fresh, per-deploy named volume** at
`/app/server/data` (pattern `{deploy-uuid}-gateway-data`). A gateway that boots
on one of those starts with an empty database: every account, key, and session
is invisible, and signups during that window land in the empty file.

Before any gateway redeploy, the data must ride along:

1. The canonical volume `xlaunch-gateway-data` on the app server holds the
   authoritative copy. Refresh it from the live container while it is healthy:
   `docker cp <gw>:/app/server/data/. /tmp/gw-canonical-dir/` then
   `cp -a /tmp/gw-canonical-dir/. /var/lib/docker/volumes/xlaunch-gateway-data/_data/`
2. After the deploy brings the new container up, stop it, copy the canonical
   data into the new container's volume
   (`cp -a <canonical>/. <new-deploy-volume>/_data/`), and start it. On boot the
   app applies any pending migrations to the restored database.

Verify after every gateway deploy: a known API key still answers `200` on
`/v1/models`, and customer/key row counts match. The real fix — making the
platform's generator mount a steady volume for stateful apps — is tracked as
platform work.
