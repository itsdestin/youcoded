// Launch speed guard: heavy libraries must not be loaded at app start.
//
// WHY (2026-12-01): ~2 s of a phone launch was Node loading backend code for features nobody had
// used yet (Word/Excel comments, the AI SDK, the MCP client, the web page reader). Those now load on
// first use. This test walks the code that loads AT STARTUP from each entry file and fails, naming
// the chain, if one of those libraries (or the files that wrap them) becomes reachable again.
//
// How it works: each file is compiled the way the real build does (so imports used only as types
// disappear, exactly as at runtime), then only the top-level `require(...)` calls are followed.
// A require inside a function (a lazy load) or an `await import()` is NOT startup work and is
// ignored. If this fails after you added an import: load it inside the function that needs it
// (see harness-session.ts `ai()` or live-comments.ts for the two patterns), do not add it here.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';

const MAIN = path.resolve(__dirname, '..', 'src/main');
const SRC = path.resolve(__dirname, '..', 'src');

// Packages that cost real startup time. Each is only needed once its feature is used.
const HEAVY_PACKAGES = ['linkedom', 'jszip', 'ai', '@mozilla/readability', 'turndown'];
const HEAVY_PREFIXES = ['@ai-sdk/', '@modelcontextprotocol/'];
// Our own files that are nothing but the heavy part. (mcp-client.ts and harness-session.ts are
// loaded at startup on purpose: they are light now, and the package check above guards them.)
const HEAVY_FILES = ['doc-comments/docx-comments.ts', 'doc-comments/xlsx-comments.ts'];

function resolveRelative(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), base]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

// WHY a cache: both entry files reach mostly the same few hundred files, and compiling each
// one is the whole cost (~15 s per walk when every walk recompiled). Each file is compiled once.
const requiresCache = new Map<string, string[]>();

/** Top-level require() specifiers of the compiled file (function bodies and classes are skipped). */
function startupRequires(file: string): string[] {
  const cached = requiresCache.get(file);
  if (cached) return cached;
  // WHY: a required .json has no require() of its own, and on Windows TypeScript
  // parses a .json-named file as JSON and asserts its path matches the normalized
  // one (D:/… vs D:\…), throwing "Debug Failure" — master's Windows runs went red.
  if (file.endsWith('.json')) return [];
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file.endsWith('.tsx') ? 'virtual.tsx' : 'virtual.ts', // a virtual name: the real path makes tsc try to write over the source
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  // WHY forward slashes (Windows CI, 2026-12-09): TypeScript stops with "Debug Failure. Expected D:/… === D:\\…" when a
  // .json file's name reaches it with Windows back-slashes; the name is only a label here.
  const sf = ts.createSourceFile(file.replace(/\\/g, '/'), js, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require'
      && n.arguments.length === 1 && ts.isStringLiteralLike(n.arguments[0])) out.push(n.arguments[0].text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  requiresCache.set(file, out);
  return out;
}

function walk(entry: string): { chainTo: Map<string, string[]>; packages: Map<string, string[]> } {
  const chainTo = new Map<string, string[]>([[entry, [entry]]]);
  const packages = new Map<string, string[]>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift()!;
    for (const spec of startupRequires(file)) {
      if (spec.startsWith('.')) {
        const target = resolveRelative(file, spec);
        if (target && !chainTo.has(target)) { chainTo.set(target, [...chainTo.get(file)!, target]); queue.push(target); }
      } else if (!packages.has(spec)) {
        packages.set(spec, chainTo.get(file)!);
      }
    }
  }
  return { chainTo, packages };
}

const show = (chain: string[]) => chain.map((f) => path.relative(SRC, f)).join(' -> ');

const ENTRIES = ['main/headless/headless-boot.ts', 'main/main.ts'];
const walks = new Map<string, ReturnType<typeof walk>>();

// WHY a named budget: compiling the whole startup graph once is this file's one-time cost
// (measured 2026-12-09: ~15 s alone on the laptop, 34 s+ with a second full suite running).
// It is paid here, not inside the first test, so no test's own 30 s limit carries it.
const WALK_BUDGET_MS = 120_000;

describe('startup does not load features nobody has used yet', () => {
  beforeAll(() => {
    for (const entry of ENTRIES) walks.set(entry, walk(path.join(SRC, entry)));
  }, WALK_BUDGET_MS);

  for (const entry of ENTRIES) {
    it(`${entry}: no heavy library or wrapper is loaded at startup`, () => {
      const { chainTo, packages } = walks.get(entry)!;
      const problems: string[] = [];
      for (const [pkg, chain] of packages) {
        const bare = pkg.startsWith('@') ? pkg.split('/').slice(0, 2).join('/') : pkg.split('/')[0];
        if (HEAVY_PACKAGES.includes(bare) || HEAVY_PREFIXES.some((p) => pkg.startsWith(p))) problems.push(`${pkg} via ${show(chain)}`);
      }
      for (const f of HEAVY_FILES) {
        const hit = chainTo.get(path.join(MAIN, f));
        if (hit) problems.push(`${f} via ${show(hit)}`);
      }
      expect(problems).toEqual([]);
    }, 120_000); // WHY: walks every file startup loads, 15 s alone; a full run on a busy machine passed the default 30 s
  }

  it('the walker sees a known static import (so a pass above means something)', () => {
    const { packages } = walks.get('main/headless/headless-boot.ts')!;
    expect([...packages.keys()]).toContain('fs');
    expect([...packages.keys()].some((p) => p === 'zod')).toBe(true);
  });
});
