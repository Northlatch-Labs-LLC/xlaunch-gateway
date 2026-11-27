# React Dashboard

The dashboard workspace builds the single-page app the gateway serves at `/`:
operator UI, the public landing page, and the customer billing portal in one
bundle. The server serves the production build from `client/dist`
(`server/src/app.ts:338-348`); everything in this workspace exists to produce
that directory.

## Stack

React 19, react-router-dom 7 (BrowserRouter), TanStack Query 5, Tailwind v4,
recharts. UI primitives are shadcn-style components on `@base-ui/react`.
Tailwind v4 is CSS-first: there is no `tailwind.config` — theming lives in the
`@theme` block of `src/index.css` (oklch variables, Geist fonts), and
`src/theme.tsx` toggles the `dark` class plus `color-scheme`.

## Development

From the repo root:

```bash
npm run dev
```

starts this workspace's Vite dev server (port 5173) alongside the API server.
The dev server proxies `/api` and `/v1` to `http://127.0.0.1:$PORT`
(default 3001), pinned to IPv4 so Windows `localhost` resolution cannot collide
with Docker Desktop listeners (`vite.config.ts:22-28`). Note the proxy does not
cover `/mcp`; test MCP from a real client against the server port.

The backend port is also baked into the bundle as the `__SERVER_PORT__`
constant (`vite.config.ts:14-16`), so the connect snippets on the Keys and
Agents pages can print a working `/v1` URL even when the dashboard runs on the
dev port.

## Routes

`BrowserRouter` with `basename={import.meta.env.BASE_URL}`. The app picks a
surface by hostname before routing (`src/App.tsx:421-441`):

| Surface | When | Routes |
| --- | --- | --- |
| Customer portal | the hostname is a registered customer host — everything renders `<PortalPage/>` | `*` |
| Landing page | operator host | `/` (lazy-loaded, its own chunk) |
| Portal preview | operator host | `/portal/*` |
| Operator dashboard | signed in through `AuthGate` | everything else |

Operator routes (`src/App.tsx:466-479`): `/models/chat` (chat-model routing
table and fallback chains), `/models/chat/:id`, `/models/fusion`,
`/playground`, `/keys`, `/agents`, `/analytics`, `/logs`. `/admin`, `/models`,
`/fallback`, `/test` and `/health` redirect to their current names.

Pages live in `src/pages/`; `src/components/` holds the shared pieces —
`keys/` (the Keys page sections and dialogs), `playground/`, `ui/` (primitives)
and top-level components such as `auth-gate`, `chain-manager`,
`command-palette` and `settings-dialog`.

## Two API clients, two sessions

The dashboard and the portal each have their own fetch wrapper and session
token, deliberately:

- `src/lib/api.ts` — operator calls, relative `/api/...` paths, Bearer token in
  sessionStorage (`xlaunch_gateway_dashboard_token`). A 401 signed by the
  gateway's own auth ends the session; upstream provider 401s relayed by
  discover/probe endpoints do not.
- `src/lib/customer-api.ts` — customer calls to `/customer-api/...` with its
  own token key, so an operator and a customer signed in on the same browser
  never share a session.

## i18n

Three locales: `en`, `fr`, `es` (`src/i18n/locales/*.json`). The provider is
hand-rolled — no i18n library. Lookup is dotted keys with `{var}`
interpolation; `en` is the fallback and ships in the main bundle while other
locales load as separate chunks. Translators only touch the JSON files.

`npm test` runs `scripts/check-i18n.mjs` after the test suite. It fails the
build when a locale is missing keys, carries extra keys, has a value type
mismatch, or its `{placeholder}` set drifts from the English string.

## Tests

```bash
npm test          # vitest + the i18n completeness check
```

28 test files under `src/`, plain vitest in the node environment — no global
jsdom and no Testing Library. Tests stub `fetch`/`sessionStorage` directly.
The few tests that need a real DOM (a recharts render, the desktop AuthGate,
landing/route-entry renders) opt in per file with an
`@vitest-environment jsdom` docblock; jsdom is pinned `^27` in the *root*
package.json on purpose — see the note at the top of `vitest.config.ts` before
touching it.

## Notes

- `client/dev/mockApi.ts` exports a mock-API Vite plugin, but nothing wires it
  into `vite.config.ts` — its "MOCK_API=1" comment is stale. Ignore it.
- The Electron desktop app (`desktop/`) renders this same build. It sets
  `window.__XLAUNCH_GATEWAY_DESKTOP__`, which switches the chrome to a
  draggable title bar and signs in through a hidden machine account
  (`src/App.tsx:139-148`, `src/components/auth-gate.tsx:15-17`).
- `npm run build` runs `tsc -b` first; type errors fail the build.
