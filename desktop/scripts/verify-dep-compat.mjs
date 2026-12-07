// Functional compatibility harness for the desktop build toolchain.
//
// The 2026-12 security wave moved the desktop toolchain across three breaking
// upgrades that upstream consumers had not themselves adapted to:
//   1. tar 7 -> 8:  `file` now REQUIRES `fs` (tar throws otherwise), the
//      no-file form returns a web ReadableStream (no .pipe()), and the fs
//      object must carry BOTH callback and promise APIs (create() writes
//      corrupt archives with fs.promises alone — verified against system
//      bsdtar). Call sites patched: app-builder-lib electronGet.js/archive.js,
//      node-gyp install.js (see patches/).
//   2. glob 7/8 -> 14: the callback API is gone; consumers must await the
//      promise form. Call sites patched: cacache verify.js, @electron/asar
//      crawlfs.js (upstream-fixed in asar 4), @electron/node-gyp replaced by
//      node-gyp 12 (tinyglobby).
//   3. minimatch 3/5/10 -> 11: callable default export removed; named
//      `minimatch()` / `Minimatch` class only.
//
// This script exercises the exact call shapes production code uses, against
// the INSTALLED tree, so a regression (an override silently reverting, a
// patch not applying on npm's reify) fails loudly here instead of mid-release.
// Run: npm run verify:deps  (wired into CI security-gate)

import { createRequire } from 'node:module';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const failures = [];
// Works regardless of `exports` maps (asar4 does not export ./package.json):
// resolve the module entry, then read the nearest package.json by path.
const versionOf = name => {
  const entryPath = require.resolve(name);
  let dir = path.dirname(entryPath);
  for (;;) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (pkg.name === name || candidate.includes(`node_modules/${name}/`)) return pkg.version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`package.json not found for ${name}`);
    dir = parent;
  }
};
const check = (name, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  PASS ${name}`))
    .catch(e => {
      failures.push(`${name}: ${e.message}`);
      console.error(`  FAIL ${name}: ${e.message}`);
    });

const withTmp = async fn => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xg-depcompat-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
};

// tar 8 needs one fs surface carrying callback AND promise APIs. Keep this in
// sync with the shapes patched into app-builder-lib / node-gyp.
const fsMerged = Object.assign({}, fs, fsp);

console.log('desktop toolchain compat verification');

await check('tar>=8 file-form contract (published entry defaults fs; raw entry throws)', async () => {
  const tar = require('tar');
  const tarVersion = require('tar/package.json').version;
  if (Number(tarVersion.split('.')[0]) < 8) {
    throw new Error(`expected tar 8+, got ${tarVersion}`);
  }
  // The published entry point (tar's `main` -> server/index) installs the
  // default fs surface; the raw `tar/core` entry does not. Contract: the
  // published entry works with {file} and NO fs; the core entry must throw,
  // proving the major-version semantics this repo's patches target.
  await withTmp(async dir => {
    const fsRaw = await import('node:fs');
    const tarCore = require('tar/core');
    let coreThrew = false;
    try {
      await tarCore.create({ file: path.join(dir, 'c.tar'), cwd: dir, portable: true }, ['.']);
    } catch {
      coreThrew = true;
    }
    if (!coreThrew) throw new Error('tar/core accepted {file} without {fs} — no fs-contract change in tar 8; patches unnecessary');
    await tar.create({ file: path.join(dir, 'p.tar'), cwd: dir, portable: true }, ['.']);
    if (!fsRaw.existsSync(path.join(dir, 'p.tar'))) throw new Error('published entry failed to write archive without fs option');
  });
});

await check('tar>=8 create {file,fs,cwd,portable,prefix} + extract {file,fs,cwd,strip,filter,onwarn}', () =>
  withTmp(async dir => {
    const tar = require('tar');
    const src = path.join(dir, 'src');
    await fsp.mkdir(path.join(src, 'inner'), { recursive: true });
    await fsp.writeFile(path.join(src, 'inner', 'a.txt'), 'a');
    await fsp.writeFile(path.join(src, 'top.txt'), 't');
    const archive = path.join(dir, 'pref.tar');
    // app-builder-lib archive.js shape
    await tar.create({ file: archive, portable: true, cwd: src, prefix: 'myapp', fs: fsMerged }, ['.']);
    // app-builder-lib electronGet.js shape
    const out = path.join(dir, 'out');
    await fsp.mkdir(out, { recursive: true });
    await tar.extract({ file: archive, cwd: out, fs: fsMerged });
    const names = (await fsp.readdir(out)).sort();
    if (!names.includes('myapp')) throw new Error(`prefix lost in extract: ${names}`);
    // node-gyp install.js shape (filter + onwarn)
    const out2 = path.join(dir, 'out2');
    await fsp.mkdir(out2, { recursive: true });
    let warned = 0;
    await tar.extract({
      file: archive, cwd: out2, strip: 1, fs: fsMerged,
      filter: p => !p.includes('inner'),
      onwarn: () => { warned += 1; },
    });
    if ((await fsp.readdir(out2)).includes('inner')) throw new Error('filter not honored');
  }),
);

await check('tar>=8 input-form extract (stream replacement shape)', () =>
  withTmp(async dir => {
    const tar = require('tar');
    const src = path.join(dir, 'src');
    await fsp.mkdir(src, { recursive: true });
    await fsp.writeFile(path.join(src, 'f.txt'), 'data');
    const out = path.join(dir, 'out');
    await fsp.mkdir(out, { recursive: true });
    // node-gyp pipeline replacement: chunks collected from res.body
    const archivePath = await writeArchive(dir, src);
    const chunks = [];
    for await (const c of fs.createReadStream(archivePath)) chunks.push(c);
    await tar.extract({ input: chunks, cwd: out, strip: 1, fs: fsMerged });
    if (!(await fsp.readFile(path.join(out, 'f.txt'), 'utf8')).startsWith('data')) throw new Error('input-form extract corrupted content');
  }),
);

async function writeArchive(dir, src) {
  const tar = require('tar');
  const a = path.join(dir, 'in.tar.gz');
  await tar.create({ file: a, gzip: true, cwd: src, fs: fsMerged }, ['.']);
  return a;
}

await check('glob>=14 promise API + hasMagic (no callback API)', () =>
  withTmp(async dir => {
    const glob = require('glob');
    await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'sub', 'x.txt'), 'x');
    await fsp.writeFile(path.join(dir, 'y.txt'), 'y');
    const found = await glob.glob(path.join(dir, '**', '*.txt'), { windowsPathsNoEscape: true });
    if (found.length !== 2) throw new Error(`glob14 promise form found ${found.length}, want 2`);
    if (typeof glob.globSync !== 'function') throw new Error('glob14 globSync missing');
    if (typeof glob.hasMagic('*.txt') !== 'boolean') throw new Error('glob14 hasMagic missing');
    // glob14's module root is NOT callable (callback API is gone). Guard:
    // any consumer doing `promisify(require('glob'))(pattern)` would hang
    // forever (promisify waits a callback that never fires) — the exact
    // trap the old cacache/@electron/node-gyp chains had. Those consumers
    // were removed in the 2026-12 wave; this assertion keeps it that way.
    if (typeof glob === 'function' || typeof glob.glob !== 'function') {
      throw new Error('glob14 module shape changed — re-audit consumers before proceeding');
    }
    const syncFound = glob.globSync(path.join(dir, '*.txt'), {});
    if (syncFound.length !== 1) throw new Error(`glob14 sync form broken: ${syncFound.length}`);
  }),
);

await check('minimatch>=11 named exports (callable default removed)', () => {
  const mm = require('minimatch');
  if (typeof mm === 'function') throw new Error('minimatch default is callable — downgraded below 11?');
  if (typeof mm.minimatch !== 'function' || typeof mm.Minimatch !== 'function') {
    throw new Error(`minimatch named exports missing: ${Object.keys(mm).join(',')}`);
  }
  if (!mm.minimatch('foo.txt', '*.txt')) throw new Error('minimatch basic match failed');
  // app-builder-lib fileMatcher.js shape: new Minimatch(pattern, opts)
  const m = new mm.Minimatch('*.txt', { matchBase: true });
  if (!m.match('foo.txt')) throw new Error('Minimatch class match failed');
});

await check('cross-spawn>=7.1.2 spawns and reports errors', () =>
  withTmp(async dir => {
    const cp = require('cross-spawn');
    const res = cp.sync(process.execPath, ['-e', 'process.exit(0)']);
    if (res.status !== 0) throw new Error(`cross-spawn sync status ${res.status}`);
    const res2 = cp.sync(process.execPath, ['-e', 'process.exit(3)']);
    if (res2.status !== 3) throw new Error('cross-spawn status propagation broken');
  }),
);

await check('@electron/asar>=4 roundtrip (createPackage/extractFile/listPackage/statFile)', () =>
  withTmp(async dir => {
    const asar = require('@electron/asar');
    const asarVersion = versionOf('@electron/asar');
    if (Number(asarVersion.split('.')[0]) < 4) throw new Error(`expected @electron/asar 4+, got ${asarVersion}`);
    const app = path.join(dir, 'app');
    await fsp.mkdir(path.join(app, 'nested'), { recursive: true });
    await fsp.writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0' }));
    await fsp.writeFile(path.join(app, 'nested', 'm.js'), 'module.exports = 42;');
    const archive = path.join(dir, 'app.asar');
    await asar.createPackage(app, archive);
    const extracted = asar.extractFile(archive, 'package.json').toString();
    if (!JSON.parse(extracted).name) throw new Error('asar extractFile roundtrip broken');
    const listed = asar.listPackage(archive);
    if (!listed.some(f => String(f).includes('m.js'))) throw new Error('asar listPackage missing nested file');
    // app-builder-lib asarFileChecker.js shape
    const st = asar.statFile(archive, 'package.json');
    if (!st.size) throw new Error('asar statFile broken');
  }),
);

await check('compat patches applied (tarFs markers in patched consumers)', () => {
  // patch-package runs in postinstall; under --ignore-scripts installs CI
  // applies it explicitly. If either mechanism silently stops, every call
  // into tar's file-form through these consumers loses its explicit-fs
  // hardening and the node-gyp streaming extract would regress to a
  // pipeline() shape tar 8 rejects. Fail loudly instead.
  const spots = [
    ['app-builder-lib/out/util/electronGet.js', 3],
    ['app-builder-lib/out/targets/archive.js', 1],
    ['node-gyp/lib/install.js', 3],
  ];
  for (const [rel, minHits] of spots) {
    const p = require.resolve(rel, { paths: [path.resolve(here, '..')] });
    const hits = fs.readFileSync(p, 'utf8').split('tarFs').length - 1;
    if (hits < minHits) throw new Error(`${rel}: tarFs marker count ${hits} < ${minHits} — patches/ not applied`);
  }
});

const versions = {};
for (const name of ['tar', 'glob', 'minimatch', 'cross-spawn', '@electron/asar', '@electron/rebuild', '@electron/universal', 'electron-builder', 'node-gyp']) {
  try {
    versions[name] = versionOf(name);
  } catch (e) {
    versions[name] = 'NOT INSTALLED';
    failures.push(`${name} not resolvable from desktop toolchain (${e.message})`);
  }
}
console.log('installed:', JSON.stringify(versions, null, 1));

if (failures.length) {
  console.error(`\n${failures.length} compat failure(s):\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log('\nall toolchain compat checks passed');
