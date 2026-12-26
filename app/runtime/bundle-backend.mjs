#!/usr/bin/env node
// bundle-backend.mjs <distDir> <packageListFile>: the backend's own code and its packages as a few files.
// Thousands of loose files are what a phone's first launch spends most of its time writing. Each source file's
// __dirname keeps pointing at the place the plain compiled tree would have it, so workers, hook scripts and data
// files are found as on a computer. The list names the packages inside, for the licence inventory.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '../../desktop');
const SRC = path.join(DESKTOP, 'src');
// Vite's own bundler: resolved through vite, so there is no second bundler to keep in step.
const fromVite = createRequire(createRequire(path.join(DESKTOP, 'package.json')).resolve('vite/package.json'));

const MAIN = 'main/headless/headless-main.ts';
/** Node only caches the compiled form of files loaded after the cache is switched on, so the switch cannot live in
 *  the big file itself: this one is what the app starts, and it loads the rest. */
const STARTER = `'use strict';
if (process.env.YOUCODED_COMPILE_CACHE !== '0') {
  try { require('module').enableCompileCache(require('../compile-cache-dir').compileCacheDir()); } catch { /* only slower */ }
}
require('./headless-app.js');
`;

/** The main entry and every worker thread, each written where its starter looks. Guard: desktop/tests/android-backend-bundle.test.ts. */
export const ENTRIES = [
  MAIN,
  'main/compile-cache-dir.ts',
  'main/chatsearch-index/index-worker.ts',
  'main/chatsearch-index/search-worker.ts',
  'main/session-discovery-worker.ts',
  'main/image-resize-worker.ts',
  'main/png-encode-worker.ts',
  'main/chat-import/worker.ts',
  'main/voice/unpack-worker.ts',
  'main/harness/office-text-worker.ts',
  'main/harness/tools/diff-worker.ts',
];

/** Shipped as real packages: native parts, or fonts found on disk by path. Each needs no other package at run time. */
export const EXTERNAL = ['node-pty', 'koffi', 'pdfjs-dist'];
/** Not on the phone: optional extras a package tries inside a try/catch, and the desktop's browser driver. */
const NEVER_INSTALLED = ['fsevents', '@aws-sdk/client-s3', 'bufferutil', 'utf-8-validate', 'canvas', '@napi-rs/canvas', 'playwright-core'];

const isExternal = (id) => [...EXTERNAL, ...NEVER_INSTALLED].some((n) => id === n || id.startsWith(n + '/')) || id.endsWith('.node');

/** The bundler names files with backslashes on Windows. */
const slashed = (id) => id.replaceAll('\\', '/');

const virtualPaths = {
  name: 'virtual-dirname',
  transform(code, id) {
    if (!id.startsWith(SRC + path.sep) || !/__dirname|__filename/.test(code)) return null;
    const rel = path.relative(SRC, id).split(path.sep).join('/');
    return {
      code: code
        .replace(/\b__dirname\b/g, `__ycPath(${JSON.stringify('dist/' + path.posix.dirname(rel))})`)
        .replace(/\b__filename\b/g, `__ycPath(${JSON.stringify('dist/' + rel.replace(/\.ts$/, '.js'))})`),
      map: null,
    };
  },
  renderChunk(code, chunk) {
    if (!code.includes('__ycPath(')) return null;
    const up = path.posix.relative(path.posix.dirname('dist/' + chunk.fileName), '.') || '.';
    return { code: `const __ycPath = (rel) => require('path').join(__dirname, ${JSON.stringify(up)}, rel);\n${code}`, map: null };
  },
};

/** The AI SDK loads undici through a require the bundler cannot see, so it would look for a package the phone does not have. */
const hiddenRequires = {
  name: 'hidden-requires',
  transform(code, id) {
    if (!slashed(id).includes('/node_modules/') || !code.includes('createRequire(getCurrentModulePath())')) return null;
    return { code: code.replace(/createRequire\(getCurrentModulePath\(\)\)\(\s*"undici"\s*\)/g, 'require("undici")'), map: null };
  },
};

async function bundleOne(entry, dist, onPackage) {
  const { rolldown } = await import(pathToFileURL(fromVite.resolve('rolldown')).href);
  const bundle = await rolldown({
    input: { [entry === MAIN ? 'main/headless/headless-app' : entry.replace(/\.ts$/, '')]: path.join(SRC, entry) },
    cwd: DESKTOP,
    platform: 'node',
    external: isExternal,
    resolve: { alias: { electron: path.join(SRC, 'main/headless/electron-headless.ts') } },
    plugins: [virtualPaths, hiddenRequires],
    checks: { ineffectiveDynamicImport: false },
    onLog(level, log, handler) {
      // A package that could not be found would otherwise become a require() that fails on the phone only.
      if (log.code === 'UNRESOLVED_IMPORT') throw new Error(log.message);
      handler(level, log);
    },
  });
  const { output } = await bundle.write({
    dir: dist,
    format: 'cjs',
    entryFileNames: '[name].js',
    chunkFileNames: 'chunks/[name]-[hash].js',
    keepNames: true,
    minify: false,
  });
  await bundle.close();
  for (const chunk of output) for (const id of (chunk.moduleIds ?? []).map(slashed)) {
    const at = id.lastIndexOf('/node_modules/');
    if (at < 0) continue;
    const root = id.indexOf('/node_modules/') + '/node_modules/'.length;
    const [scope, name] = id.slice(at + '/node_modules/'.length).split('/');
    const pkg = scope.startsWith('@') ? `${scope}/${name}` : scope;
    onPackage(id.slice(root, at + '/node_modules/'.length) + pkg);
  }
  return output;
}

/** Returns the files written and the packages inside them, by their folder under node_modules. */
export async function bundleBackend(dist) {
  const packages = new Set();
  // One bundle per entry. Bundled together, code shared with the main entry stays in the main file, and a worker
  // that needs it would run the whole backend's start-up inside its thread.
  const files = (await Promise.all(ENTRIES.map((e) => bundleOne(e, dist, (p) => packages.add(p))))).flat();
  fs.writeFileSync(path.join(dist, 'main/headless/headless-main.js'), STARTER);
  return { files, packages: [...packages].sort() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dist, listFile] = process.argv.slice(2);
  if (!dist || !listFile) { console.error('usage: bundle-backend.mjs <distDir> <packageListFile>'); process.exit(2); }
  const { files, packages } = await bundleBackend(path.resolve(dist));
  fs.writeFileSync(listFile, JSON.stringify({ bundled: packages, separate: EXTERNAL }, null, 2) + '\n');
  const size = files.reduce((n, c) => n + (c.code?.length ?? 0), 0);
  console.log(`[bundle-backend] ${files.length} files, ${(size / 1e6).toFixed(1)} MB, ${packages.length} packages inside`);
}
