#!/usr/bin/env node
// build-backend.mjs <outDir>: the backend bundled for iPhone, because nodejs-mobile is Node 18 (no
// require() of ES modules) and thousands of loose files are slow in a signed app. __dirname is rewritten
// per source file to the tsc layout:
//   dist/main/headless/ios-boot.js, ios-main.js; workers beside their starters;
//   dist/renderer/data/skill-registry.json; hook-scripts/; scripts/install-hooks.js;
//   dist/ios-shell/worker.js (one thread per command)
// Needs `npm ci` here and in desktop/.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '../../desktop');
const SRC = path.join(DESKTOP, 'src');
let OUT = '';

/** Worker threads the headless backend starts with `new Worker(path.join(__dirname, '<name>.js'))`. Each is its
 *  own bundle at the path its starter computes. Keep in step with `rg "new Worker\(" desktop/src/main`
 *  (guard: desktop/tests/ios-backend-bundle.test.ts). */
export const WORKER_ENTRIES = [
  'main/chatsearch-index/index-worker.ts',
  'main/chatsearch-index/search-worker.ts',
  'main/session-discovery-worker.ts',
  'main/image-resize-worker.ts',
  'main/harness/office-text-worker.ts',
  'main/harness/tools/diff-worker.ts',
];
const MAIN_ENTRY = 'main/headless/ios-main.ts';

/**
 * The built-in command line. Its worker and registration live in ios/runtime/shell/, so desktop and
 * Android never get just-bash or just-git.
 */
const SHELL_DIR = path.join(HERE, 'shell');
const SHELL_WORKER = { file: path.join(SHELL_DIR, 'worker.ts'), out: 'ios-shell/worker.js' };
/** The thread a `node` command's script runs on (shell/node-runner.ts). */
const NODE_RUNNER = { file: path.join(SHELL_DIR, 'node-runner.ts'), out: 'ios-shell/node-runner.js' };
const SHELL_REGISTER = path.join(SHELL_DIR, 'register.ts');
/** "The box": the real Claude Code in a small Linux computer inside a hidden page (design: box/bridge.ts). Its
 *  start-up registration, and the thread that runs the backend's own terminal worker (desktop's pty-worker.js) with
 *  the box standing in for the terminal library. */
const BOX_DIR = path.join(HERE, 'box');
const BOX_REGISTER = path.join(BOX_DIR, 'register.ts');
const BOX_THREAD = { file: path.join(BOX_DIR, 'pty-thread.ts'), out: 'ios-box/pty-thread.js', alias: { 'node-pty': path.join(BOX_DIR, 'node-pty-box.ts') }, bundleAlso: ['node-pty'] };
/** Corrects saved paths after iOS moves the app's data folder; must run before the backend reads any (container-move.ts). */
const CONTAINER_MOVE = path.join(HERE, 'container-move.ts');
/** Test-only: with YOUCODED_IOS_SHELL_SELFTEST=1 the simulator build also carries a start-up self-test (shell/selftest.ts),
 *  so CI can run the conformance list inside the real app. Never set for a release build. */
const SELFTEST = process.env.YOUCODED_IOS_SHELL_SELFTEST === '1' ? path.join(SHELL_DIR, 'selftest.ts') : null;

/** Modules that cannot exist on an iPhone (native add-ons built per platform, or a browser driver). Left as
 *  `require()` calls that throw only if a code path that cannot run on a phone is actually reached. */
// @aws-sdk/client-s3: unzipper names it for opening zips straight from S3, which we never do; it is not installed.
const EXTERNAL = ['node-pty', 'koffi', 'fsevents', 'playwright-core', '@aws-sdk/client-s3', '*.node'];
/**
 * just-bash's optional parts are left as require() calls that throw: compressors (one is LGPL), SQLite
 * (needs WebAssembly), the TypeScript compiler and the network guard.
 */
const SHELL_EXTERNAL = ['@mongodb-js/zstd', 'node-liblzma', 'sql.js', 'typescript', 'guarded-fetch'];

/** Rewrites `__dirname` / `__filename` in the backend's own sources to the compiled-tree path of that file. */
const virtualPaths = {
  name: 'youcoded-virtual-dirname',
  setup(b) {
    b.onLoad({ filter: /\.(ts|js)$/, namespace: 'file' }, async (args) => {
      if (!args.path.startsWith(SRC + path.sep)) return undefined;
      const text = await fs.promises.readFile(args.path, 'utf8');
      if (!/__dirname|__filename/.test(text)) return undefined;
      const rel = path.relative(SRC, args.path).split(path.sep).join('/');
      const dir = path.posix.dirname(rel);
      const file = rel.replace(/\.ts$/, '.js');
      const contents = text
        .replace(/\b__dirname\b/g, `__ycPath(${JSON.stringify('dist/' + dir)})`)
        .replace(/\b__filename\b/g, `__ycPath(${JSON.stringify('dist/' + file)})`);
      return { contents, loader: args.path.endsWith('.ts') ? 'ts' : 'js' };
    });
  },
};

/** Code-point ranges of one Unicode property, as the body of a character class. Worked out HERE, on the build
 *  machine, whose Node has the Unicode data the iPhone's Node lacks (see ios-compat.ts). */
function unicodeTable(name) {
  const re = new RegExp(`\\p{${name}}`, 'u');
  const esc = (cp) => `\\u{${cp.toString(16).toUpperCase()}}`;
  let body = '';
  let start = -1;
  for (let cp = 0; cp <= 0x110000; cp++) {
    // Lone surrogates cannot be written in a /u class range end-to-end with their neighbours; skip that block.
    const hit = cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) && re.test(String.fromCodePoint(cp));
    if (hit && start < 0) start = cp;
    if (!hit && start >= 0) { body += start === cp - 1 ? esc(start) : `${esc(start)}-${esc(cp - 1)}`; start = -1; }
  }
  return body;
}

/** Every Unicode property the given bundle text names in a `\p{…}` (as a literal, or inside a string). */
function propertiesNamedIn(text) {
  const names = new Set();
  for (const m of text.matchAll(/\\{1,2}[pP]\{([A-Za-z_=]+)\}/g)) names.add(m[1]);
  return names;
}

/**
 * On this Node a Unicode-property regex literal stops the whole file loading; new RegExp reaches the
 * fallback in ios-compat.ts. Found with the TypeScript parser, never a text pattern.
 */
function lowerPropertyLiterals(file, text) {
  if (!/\\[pP]\{/.test(text)) return text;
  const ts = createRequire(path.join(DESKTOP, 'package.json'))('typescript');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
  const edits = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const raw = node.getText(source);
      const close = raw.lastIndexOf('/');
      const body = raw.slice(1, close);
      if (/\\[pP]\{/.test(body)) edits.push({ start: node.getStart(source), end: node.getEnd(), text: `new RegExp(${JSON.stringify(body)}, ${JSON.stringify(raw.slice(close + 1))})` });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** Everything this build produces: [{ file, out, external?, inject?, alias?, bundleAlso? }] — the source file, where its bundle goes under
 *  <outDir>/dist, extra modules left out of just that bundle, and extra files run first in just that bundle. */
function targets() {
  return [
    // WHY the registration is injected here and not imported by ios-main.ts: that is desktop source, which must never
    // know about the iPhone-only shell (and its packages).
    { file: path.join(SRC, MAIN_ENTRY), out: MAIN_ENTRY.replace(/\.ts$/, '.js'), inject: [CONTAINER_MOVE, SHELL_REGISTER, BOX_REGISTER, ...(SELFTEST ? [SELFTEST] : [])] },
    ...WORKER_ENTRIES.map((entry) => ({ file: path.join(SRC, entry), out: entry.replace(/\.ts$/, '.js') })),
    { file: SHELL_WORKER.file, out: SHELL_WORKER.out, external: SHELL_EXTERNAL },
    { file: NODE_RUNNER.file, out: NODE_RUNNER.out },
    BOX_THREAD,
  ];
}

async function bundle(target, unicodeTables = {}) {
  const outfile = path.join(OUT, 'dist', target.out);
  // How many folders up from this bundle's own folder the layout root is ("dist/main/headless" → 3).
  const up = path.posix.dirname('dist/' + target.out).split('/').map(() => '..').join('/');
  const result = await build({
    entryPoints: [target.file],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    // Syntax only (optional chaining etc. are fine on 18; this guards anything newer). Library gaps: ios-compat.ts.
    target: 'node18',
    // WHY an alias and not Android's Module._resolveFilename hook: a bundler resolves `electron` at build time.
    alias: {
      electron: path.join(SRC, 'main/headless/electron-headless.ts'),
      // undici needs WebAssembly, which the iPhone's Node lacks: see ios-undici.ts.
      undici: path.join(SRC, 'main/headless/ios-undici.ts'),
      // just-bash's ES-module build imports `undici` by name, which the line above would break; its CommonJS build is one
      // self-contained file, so the shell uses that.
      'just-bash': path.join(HERE, 'node_modules/just-bash/dist/bundle/index.cjs'),
      // The shell's zip/unzip use the app's own copy (desktop already depends on it); nothing is installed twice.
      jszip: path.join(SRC, '../node_modules/jszip/lib/index.js'),
      // The box's bridge (ios/runtime/box/) uses the app's own WebSocket package, as the shell does with jszip.
      ws: path.join(SRC, '../node_modules/ws/index.js'),
      ...(target.alias ?? {}),
    },
    // `bundleAlso`: a module left out everywhere else that THIS bundle swaps for its own stand-in (the box's node-pty).
    external: [...EXTERNAL, ...(target.external ?? [])].filter((name) => !(target.bundleAlso ?? []).includes(name)),
    plugins: [virtualPaths],
    // The fills (ios-compat.ts) run before any module of the bundle: see ios-prelude.ts.
    inject: [path.join(SRC, 'main/headless/ios-prelude.ts'), ...(target.inject ?? [])],
    // The shell's .json test list (self-test build only) and nothing else needs a loader beyond the defaults.
    loader: { '.json': 'json' },
    // __YC_DEV_TOOLS__: our own copy only (YOUCODED_IOS_TOOLS=1, see ios/YouCoded/DevCable.swift). False in the
    // public copy, which lets the bundler drop the cable test-task runner from it altogether.
    define: { __YC_UNICODE_TABLES__: JSON.stringify(unicodeTables), __YC_DEV_TOOLS__: process.env.YOUCODED_IOS_TOOLS === '1' ? 'true' : 'false' },
    banner: { js: `const __ycRoot = require('path').resolve(__dirname, ${JSON.stringify(up)});\nconst __ycPath = (rel) => require('path').join(__ycRoot, rel);` },
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    // Names survive so stack traces in the phone's log stay readable.
    minify: false,
    keepNames: true,
  });
  const built = await fs.promises.readFile(outfile, 'utf8');
  const text = lowerPropertyLiterals(outfile, built);
  if (text !== built) await fs.promises.writeFile(outfile, text);
  return { outfile, inputs: Object.keys(result.metafile.inputs).length, metafile: result.metafile, text };
}

/** esbuild drops licence texts, so copy them to legal/<name>/ (just-bash and just-git require it). */
async function shipLicenses(metafile) {
  const roots = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const m = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.split(path.sep).join('/'));
    if (m) roots.add(m[1]);
  }
  // just-bash's own file is one pre-built bundle with most of its dependencies already inside it, so the metafile cannot
  // see them: add every package it declares (except the ones left out of our bundle) by name.
  const jb = JSON.parse(await fs.promises.readFile(path.join(HERE, 'node_modules/just-bash/package.json'), 'utf8'));
  for (const dep of Object.keys(jb.dependencies ?? {})) {
    if (!SHELL_EXTERNAL.includes(dep) && fs.existsSync(path.join(HERE, 'node_modules', dep))) roots.add(path.join(HERE, 'node_modules', dep));
  }
  for (const root of [...roots].sort()) {
    // The metafile names inputs relative to the folder esbuild ran in (the current one).
    const dir = path.resolve(root);
    const pkgName = JSON.parse(await fs.promises.readFile(path.join(dir, 'package.json'), 'utf8')).name ?? path.basename(dir);
    for (const file of await fs.promises.readdir(dir)) {
      if (!/^(licen[sc]e|notice|copying)/i.test(file)) continue;
      await fs.promises.mkdir(path.join(OUT, 'legal', pkgName), { recursive: true });
      await fs.promises.copyFile(path.join(dir, file), path.join(OUT, 'legal', pkgName, file));
    }
  }
}

async function main() {
  if (!process.argv[2]) { console.error('usage: build-backend.mjs <outDir>'); process.exit(2); }
  OUT = path.resolve(process.argv[2]);
  await fs.promises.rm(OUT, { recursive: true, force: true });
  await fs.promises.mkdir(OUT, { recursive: true });

  // Two passes: the first finds which Unicode properties the code names, the second bakes their tables in.
  const names = new Set();
  for (const target of targets()) {
    for (const n of propertiesNamedIn((await bundle(target)).text)) names.add(n);
  }
  const tables = {};
  for (const name of [...names].sort()) {
    try { tables[name] = unicodeTable(name); } catch { console.warn(`[ios-backend] unknown Unicode property \\p{${name}} left as written`); }
  }
  console.log(`[ios-backend] Unicode properties baked in: ${Object.keys(tables).join(', ') || '(none)'}`);

  for (const target of targets()) {
    const { outfile, inputs, metafile } = await bundle(target, tables);
    if (target.out === SHELL_WORKER.out) await shipLicenses(metafile);
    const size = (await fs.promises.stat(outfile)).size;
    console.log(`[ios-backend] ${path.relative(OUT, outfile)}  ${(size / 1e6).toFixed(1)} MB  (${inputs} modules)`);
  }

  // A separate tiny file: if the big bundle cannot parse, Node's exit(1) would end the app silently.
  // This reports it (YOUCODED_HEADLESS_EXIT).
  await fs.promises.writeFile(path.join(OUT, 'dist/main/headless/ios-boot.js'), `'use strict';
process.on('uncaughtException', function (e) { console.error('[ios] uncaught exception:', (e && e.stack) || e); });
try {
  require('./ios-main.js');
} catch (e) {
  console.error('[ios] the backend could not be loaded:', (e && e.stack) || e);
  try { require('fs').writeSync(1, 'YOUCODED_HEADLESS_EXIT 1\\n'); } catch (_) {}
}
`);

  const pkg = JSON.parse(await fs.promises.readFile(path.join(DESKTOP, 'package.json'), 'utf8'));
  await fs.promises.writeFile(path.join(OUT, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version }, null, 2) + '\n');
  await fs.promises.mkdir(path.join(OUT, 'dist/renderer/data'), { recursive: true });
  await fs.promises.copyFile(path.join(SRC, 'renderer/data/skill-registry.json'), path.join(OUT, 'dist/renderer/data/skill-registry.json'));
  await fs.promises.cp(path.join(DESKTOP, 'hook-scripts'), path.join(OUT, 'hook-scripts'), { recursive: true });
  await fs.promises.mkdir(path.join(OUT, 'scripts'), { recursive: true });
  await fs.promises.copyFile(path.join(DESKTOP, 'scripts/install-hooks.js'), path.join(OUT, 'scripts/install-hooks.js'));
  console.log(`[ios-backend] done: ${OUT}`);
}

// Run only as a script: the bundle test imports WORKER_ENTRIES without building.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
