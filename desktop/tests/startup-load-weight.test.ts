// Launch speed guard: heavy libraries must not load at app start (~2 s of a phone launch).
// Each file is compiled as the build does (type-only imports vanish) and only top-level
// require() calls are followed. If this fails after adding an import, load it inside the
// function that needs it (harness-session.ts `ai()`, live-comments.ts); do not add it here.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';

const MAIN = path.resolve(__dirname, '..', 'src/main');
const SRC = path.resolve(__dirname, '..', 'src');

// Packages that cost real startup time. Each is only needed once its feature is used.
const HEAVY_PACKAGES = ['linkedom', 'jszip', 'ai', '@mozilla/readability', 'turndown', 'undici'];
const HEAVY_PREFIXES = ['@ai-sdk/', '@modelcontextprotocol/'];
// Our own files that are nothing but the heavy part. (mcp-client.ts and harness-session.ts are
// loaded at startup on purpose: they are light now, and the package check above guards them.)
const HEAVY_FILES = ['doc-comments/docx-comments.ts', 'doc-comments/xlsx-comments.ts', 'doc-comments/ooxml.ts'];

function resolveRelative(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx'), base]) {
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

// Compiling the startup graph takes 15-35 s+ on a loaded machine; it is paid in its own
// budget so no test's 30 s limit carries it.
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

// The file viewers read documents in a Web Worker, which has its own copy of the library. A static
// import on the screen side loads it a second time on the screen's own thread for a backup path only.
describe('a file viewer does not load the library its worker reads with', () => {
  for (const [viewer, lib] of [['XlsxView.tsx', 'exceljs'], ['DocxView.tsx', 'mammoth']]) {
    it(`${viewer}: ${lib} is loaded only inside the backup path`, () => {
      const { chainTo, packages } = walk(path.join(SRC, 'renderer/components/artifact-views', viewer));
      const found = [...packages].filter(([pkg]) => pkg.split('/')[0] === lib).map(([pkg, chain]) => `${pkg} via ${show(chain)}`);
      expect(found).toEqual([]);
      // the walker did follow the viewer's own imports, so the empty list means something
      expect(chainTo.size).toBeGreaterThan(3);
    }, WALK_BUDGET_MS);
  }
});
