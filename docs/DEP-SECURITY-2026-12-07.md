# Desktop Toolchain Dependency Security Wave — 2026-12-07

Closes all 26 open Dependabot alerts on `desktop/package-lock.json` (alerts
199–232) and installs the gates that keep the count at zero.

## What accumulated and why

Every alert traced to four packages in the desktop build toolchain lockfile:
`tar` (20 alerts, worst: critical Windows command injection in cross-spawn
alongside a 20-advisory tar family), `cross-spawn` (3), `glob` (1),
`minimatch` (1). They accumulated invisibly because:

- root CI and `security-gate.yml` audit only **root production deps**
  (`npm audit --omit=dev`); the desktop workspace was never installed or
  audited anywhere,
- Dependabot flagged the issues but nothing on the repo side consumed the
  signal.

## The fix (three layers, all durable)

### 1. Dependency resolution (`desktop/package.json` overrides + devDeps)

| Package | Before | After | Why |
|---|---|---|---|
| tar | `^7.5.19` override | `^8.0.2` override | all 20 advisories fixed in 8.0.0–8.0.2 |
| minimatch | `^11.0.9` (range 7–11) | `^11.0.11` (same range) | alert 231 fixed in 11.0.10 |
| cross-spawn | unconstrained (7.0.6) | `^7.1.2` override | alerts 208/221/229 fixed ≤7.1.1 |
| glob | unconstrained (7.2.3/8.1.0) | `^14.0.6` override | alert 230 fixed in 14.0.6 |
| rimraf | unconstrained (2.6.3/3.0.2) | `^6.1.4` override | glob14-native; removes last glob7 consumer |
| vite | unconstrained (8.x beta-adjacent) | `^7.0.0` override | npm 10 arborist crash (see below) |
| @electron/rebuild | `^3.7.0` | `^4.2.1` | kills @electron/node-gyp fork + cacache/make-fetch-happen/glob8 chain |
| @electron/asar | (transitive 3.4.1) | `^4.3.2` override | asar4 is glob14-native |
| @electron/universal | (transitive 2.0.3) | `^3.0.6` override | universal3 is asar4-native |
| electron-builder | `^26.15.3` | `^26.18.1` | latest stable; matched pair with the overrides above |

Ecosystem notes (verified live, see verify-dep-compat.mjs):
- tar 8's published entry auto-defaults `fs`; the raw `tar/core` entry throws
  without it. tar 8 dropped Node-stream `pipeline()` integration for extract.
- glob 14 removed the callback API: `promisify(require('glob'))(...)` hangs
  forever instead of erroring. Consumers in this tree (cacache chain via
  rebuild 3, asar3's crawlfs) were upgraded/removed rather than wrapped.
- minimatch 11 removed the callable default export; consumers use named
  `minimatch`/`Minimatch` (app-builder-lib) or nested old copies that no
  advisory covers (glob's 3.x/5.x/9.x — left in place deliberately).
- npm 10.9.9 arborist crashes (`Cannot read properties of null (edgesOut)`)
  resolving vitest 4.1.12 against vite 8.4.x's devtools peer web; vite is
  pinned to stable 7.

### 2. Consumer compatibility patches (`desktop/patches/`)

Upstream (electron-builder 26.x/27-alpha, node-gyp 12/13) still calls tar with
shapes tar 8 rejects or silently under-hardens:

- `app-builder-lib+26.18.1.patch` — electronGet.js + archive.js: pass an
  explicit merged-fs surface (`Object.assign({}, fs, fs/promises)`) on every
  tar call.
- `node-gyp+12.4.0.patch` — install.js: same explicit fs on the file-form
  extract; the streaming download path now collects `res.body` chunks and
  extracts via tar 8's `input:` form (tar 8 has no `.pipe()` extract).

Applied automatically via `postinstall: patch-package`; guarded by a
marker-count assertion in `scripts/verify-dep-compat.mjs` so an unapplied
patch fails the gate instead of surfacing mid-release. When electron-builder
or node-gyp ships tar-8-native releases, delete the matching patch file and
bump the override.

### 3. Gates (so this cannot silently regrow)

- `desktop/scripts/check-dep-floor.mjs` — lockfile tripwire: fails if any
  tar/cross-spawn/glob/minimatch instance falls inside a vulnerable range
  from this wave (ranges + alert numbers inlined), or if a second lockfile
  ever appears. Wired into security-gate.
- `desktop/scripts/verify-dep-compat.mjs` — functional harness: exercises the
  exact tar8/glob14/minimatch11/asar4 call shapes production code uses,
  against the installed tree, plus the patch markers. Wired into
  security-gate and `npm run verify:deps`.
- `security-gate.yml` new `desktop-toolchain` job: cold `npm ci`, explicit
  patch-package, tripwire, harness, `npm audit --omit=dev --audit-level=high`
  on the desktop lockfile.
- `.github/dependabot.yml` — new: covers root **and** `/desktop` weekly.
- Root `ci.yml` unchanged (desktop suite runs in the security gate).

## Deliberately not done

- Nested minimatch 3.1.5/5.1.9/9.0.9 copies left installed: no advisory
  covers them; forcing 11 there risks breaking glob7-era APIs for zero
  security gain. The tripwire encodes exactly this policy.
- electron-builder 27 (alpha) has native tar8/asar4 support but is pre-stable;
  the patches bridge 26.18.1 until 27 goes GA.

## Incidental fix (required to ship green)

PR #60 added `startHarnessAccessPrune()` to `server/src/index.ts` but not to
the desktop embedder; the boot-mirror test (`server-host-boot.test.ts`) caught
it. `desktop/src/server-host.ts` now runs the same boot sweep + hourly prune,
with the mock + expected-order entries added to the test.

## Verification (all captured locally before push)

- desktop: `npm test` 21/21; `tsc --noEmit` clean; `npm audit` 0 (was 18);
  `npm audit --omit=dev --audit-level=high` exit 0
- cold `npm ci --ignore-scripts` + explicit patch-package from committed
  lockfile: tripwire PASS, harness PASS (and harness FAILS on an unpatched
  tree — negative-tested)
- root workspace: full suite 275/275 across server/client/cli + i18n
- lockfile: exactly one tar (8.1.5), one glob (14.0.8), one cross-spawn
  (7.1.2), minimatch top-level 11.0.11
