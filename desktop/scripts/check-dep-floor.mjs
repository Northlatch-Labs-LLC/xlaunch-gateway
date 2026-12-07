#!/usr/bin/env node
// Dependabot-alert tripwire for the desktop toolchain lockfile.
//
// The 2026-12 wave let 26 alerts accumulate in desktop/package-lock.json
// because every gate audited only root production deps (--omit=dev) and CI
// never installed the desktop workspace. This script makes the vulnerability
// classes behind those alerts a hard local failure, independent of Dependabot
// (and of GitHub's alert delivery latency):
//
//   1. Every tar/glob/minimatch/cross-spawn instance in the lockfile must be
//      outside every known-vulnerable version range from that wave (ranges
//      kept explicitly below, with alert numbers, so the reasoning survives
//      alert closure). Old-but-never-vulnerable copies (e.g. minimatch 3/5/9
//      nested under glob/filelist/dir-compare) are fine and expected.
//   2. No second lockfile may appear: desktop/package-lock.json is the only
//      nested lock Dependabot scans. A stray lock = an unaudited dep tree =
//      the exact failure mode that produced this wave.
//
// Exit 0 = clean. Non-zero = print the offending entries and fail.
// Wired into .github/workflows/security-gate.yml (desktop-toolchain job) and
// runnable as: node scripts/check-dep-floor.mjs

import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');

// Known-vulnerable ranges from the 2026-12 wave (Dependabot alerts 199-232).
// An instance fails the tripwire iff its version falls inside ANY range.
// Keep in vulnerable-range semantics (not "latest floor") so ancient nested
// copies that no advisory covers don't force pointless major-bump pressure.
const VULNERABLE_RANGES = [
  {
    name: 'tar',
    alerts: [199, 200, 201, 202, 203, 204, 205, 206, 207, 209, 210, 211, 212, 213, 214, 216, 217, 218, 219, 220, 232],
    reason: 'symlink escape / PAX forgery / memory-amplification family',
    ranges: [['0.0.0', '8.0.2']],
  },
  {
    name: 'cross-spawn',
    alerts: [208, 221, 229],
    reason: 'Windows command/argument injection',
    ranges: [['7.0.0', '7.1.1'], ['0.0.0', '6.0.8']],
  },
  {
    name: 'glob',
    alerts: [230],
    reason: 'ignore-pattern bypass when root contains braces',
    ranges: [['0.0.0', '14.0.6']],
  },
  {
    name: 'minimatch',
    alerts: [231],
    reason: 'shared matcher cache-key bypass',
    ranges: [['11.0.6', '11.0.10']],
  },
];

// Compare dotted numeric versions; a prerelease sorts BELOW its base release.
function cmp(a, b) {
  const pa = String(a).split('-')[0].split('.');
  const pb = String(b).split('-')[0].split('.');
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = Number(pa[i] || 0);
    const y = Number(pb[i] || 0);
    if (x !== y) return x - y;
  }
  const aPre = String(a).includes('-');
  const bPre = String(b).includes('-');
  if (aPre !== bPre) return aPre ? -1 : 1;
  return 0;
}

// range is inclusive-exclusive [lo, hi): matches lo <= v < hi, except the
// 0.0.0 sentinel which matches everything below hi.
function inRange(v, [lo, hi]) {
  if (lo === '0.0.0') return cmp(v, hi) < 0;
  return cmp(v, lo) >= 0 && cmp(v, hi) < 0;
}

const lockPath = path.join(desktopDir, 'package-lock.json');
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
const pkgs = lock.packages ?? {};

const problems = [];

for (const { name, alerts, reason, ranges } of VULNERABLE_RANGES) {
  const suffix = 'node_modules/' + name;
  const instances = [];
  for (const [key, entry] of Object.entries(pkgs)) {
    // lockfile-v3 package entries; match any nesting depth exactly
    if (!key.endsWith(suffix)) continue;
    if (!key.endsWith('/' + suffix) && key !== suffix) continue;
    if (!entry.version) continue;
    instances.push({ where: key, version: entry.version });
  }
  if (instances.length === 0) {
    console.log(`  ok ${name}: absent from lockfile (nothing to trip on)`);
    continue;
  }
  let bad = 0;
  for (const { where, version } of instances) {
    const hit = ranges.find(r => inRange(version, r));
    if (hit) {
      bad += 1;
      problems.push(`${name}@${version} at "${where}" is vulnerable (alerts ${alerts.join(',')}: ${reason})`);
    }
  }
  if (bad === 0) {
    const vs = [...new Set(instances.map(i => i.version))].join(', ');
    console.log(`  ok ${name}: ${instances.length} instance(s) @ ${vs}, none in vulnerable ranges`);
  }
}

// Stray-lockfile rule: desktop/package-lock.json is intentional; any OTHER
// nested lockfile is an unaudited tree.
const allowedLocks = new Set([lockPath]);
const skipDirs = new Set(['node_modules', '.missions', 'client-dist', 'dist-electron', 'build', 'dist', '.git']);
const queue = [desktopDir];
while (queue.length) {
  const dir = queue.pop();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (skipDirs.has(e.name)) continue;
      queue.push(p);
    } else if (e.name === 'package-lock.json' && !allowedLocks.has(p)) {
      problems.push(`stray lockfile: ${p} (desktop/package-lock.json must remain the only nested lock)`);
    }
  }
}

if (problems.length) {
  console.error(`\ndep-floor tripwire FAILED (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log('dep-floor tripwire passed');
