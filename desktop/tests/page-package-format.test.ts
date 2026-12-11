// pages sharing task 3: the package format. The shared cases are the same file the marketplace CI
// twin's test reads, so the two validators cannot drift apart unnoticed.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { PAGE_SESSION_HIDDEN_CHARS } from '../src/shared/pages-types';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  PackageError, LIMITS, parsePackage, buildPackage, canonicalPageJson, jsonDepth, jsonShape, pathCollision, reservedProblem, deriveMeta,
} from '../src/main/pages/sharing/package-format';
import { contentId } from '../src/main/content-id';

interface Case {
  name: string; expect: string; files: { path: string; text: string }[]; page?: Record<string, unknown>;
  pkg?: Record<string, unknown>; fileTweaks?: Record<string, Record<string, unknown>>; appVersion?: string;
}
const cases = (JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/pages-sharing/package-cases.json', import.meta.url)), 'utf8')) as { cases: Case[] }).cases;

// Mirrors wecoded-marketplace/scripts/pages/test/helpers.mjs buildDoc.
function buildDoc(c: Case) {
  const files = c.files.map((f) => ({ path: f.path, bytes: Buffer.from(f.text, 'utf8') }));
  const page = c.page ?? { name: 'Money', connections: [] };
  if (!files.some((f) => f.path === 'page.json')) files.push({ path: 'page.json', bytes: Buffer.from(c.page && 'updatedAt' in c.page ? JSON.stringify(page) : canonicalPageJson(page)) });
  // WHY the try: an unsafe path cannot be fingerprinted; the validator must refuse it for its path first.
  let id = 'sha256:' + '0'.repeat(64);
  try { id = contentId(files); } catch { /* keep the placeholder */ }
  const doc: any = {
    format: 'youcoded-page', formatVersion: 1, id: 'money-3f9a2c', name: 'Money', description: 'd', version: 1,
    contentId: id, minApp: '1.0.0', createdAt: '2026-12-10T00:00:00Z',
    files: files.map((f) => ({ path: f.path, size: f.bytes.length, encoding: 'utf8', data: f.bytes.toString('utf8') })),
    ...(c.pkg ?? {}),
  };
  for (const f of doc.files) Object.assign(f, c.fileTweaks?.[f.path] ?? {});
  return doc;
}
const gz = (doc: unknown) => gzipSync(Buffer.from(JSON.stringify(doc)));
const codeOf = (fn: () => unknown): string => { try { fn(); return 'ok'; } catch (e) { return e instanceof PackageError ? e.code : `other:${e}`; } };

describe('package format: shared cases', () => {
  for (const c of cases) {
    it(c.name, () => {
      const code = codeOf(() => parsePackage(gz(buildDoc(c)), c.appVersion ? { appVersion: c.appVersion } : {}));
      expect(code).toBe(c.expect);
    });
  }
});

describe('package format: round trip and canonical form', () => {
  const input = {
    id: 'money-3f9a2c', name: 'Money', description: 'Budget', version: 2,
    pageHtml: '<h1>Hi</h1>', pageMd: 'notes',
    pageJson: { name: 'Money', updatedAt: '2026-01-01', programFiles: ['run.mjs', 'lib/h.mjs'], connections: [{ id: 'p1', kind: 'program', file: 'run.mjs' }] },
    programs: { 'run.mjs': 'import "./lib/h.mjs"', 'lib/h.mjs': 'export {}' },
    starterData: { bills: [1, 2] },
  };

  it('builds and reads back the same files, starter data and ids', () => {
    const built = buildPackage(input);
    const back = parsePackage(built.bytes);
    expect(back.contentId).toBe(built.contentId);
    expect(back.pkg.starterData).toEqual({ bills: [1, 2] });
    expect(back.files.map((f) => f.path).sort()).toEqual(['lib/h.mjs', 'page.html', 'page.json', 'page.md', 'run.mjs']);
  });

  it('keeps non-text bytes exactly (base64 only when the bytes are not valid text)', () => {
    const bin = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
    const built = buildPackage({ ...input, programs: { 'run.mjs': bin, 'lib/h.mjs': 'x' } });
    const back = parsePackage(built.bytes);
    expect(back.files.find((f) => f.path === 'run.mjs')!.bytes.equals(bin)).toBe(true);
  });

  it('ignores updatedAt: saving twice with a different stamp gives the same id', () => {
    const a = buildPackage(input).contentId;
    const b = buildPackage({ ...input, pageJson: { ...input.pageJson, updatedAt: '2030-12-31' } }).contentId;
    expect(a).toBe(b);
  });

  it('packages exactly the named files and nothing else', () => {
    const built = buildPackage({ ...input, pageMd: undefined, programs: { 'run.mjs': 'a', 'lib/h.mjs': 'b' } });
    expect(built.files.map((f) => f.path).sort()).toEqual(['lib/h.mjs', 'page.html', 'page.json', 'run.mjs']);
  });

  it('canonical page.json has sorted keys and no updatedAt', () => {
    const t = canonicalPageJson({ z: 1, a: { y: 1, b: 2 }, updatedAt: 'x' });
    expect(t).toBe('{\n  "a": {\n    "b": 2,\n    "y": 1\n  },\n  "z": 1\n}\n');
  });

  it('refuses to build a package whose program set is wrong', () => {
    expect(codeOf(() => buildPackage({ ...input, programs: { 'run.mjs': 'a' } }))).toBe('PROGRAM_FILES');
  });
});

describe('package format: limits', () => {
  const base = () => buildDoc({ name: '', expect: '', files: [{ path: 'page.html', text: 'x' }] });

  it('stops an inflated-JSON bomb at the cap', () => {
    const bomb = gzipSync(Buffer.alloc(LIMITS.maxInflatedJson + 10, 0x20));
    expect(bomb.length).toBeLessThan(100_000);
    expect(codeOf(() => parsePackage(bomb))).toBe('TOO_BIG');
  });

  it('refuses more than 200 files before decoding any of them', () => {
    const doc = base();
    doc.files = Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.js`, size: 1, encoding: 'utf8', data: 1e9 }));
    expect(codeOf(() => parsePackage(gz(doc)))).toBe('TOO_MANY_FILES');
  });

  it('refuses a decoded total over 20 MB from the declared sizes, before decoding', () => {
    const doc = base();
    doc.files[0].size = 1;
    doc.files.push({ path: 'run.mjs', size: LIMITS.maxDecodedTotal + 1, encoding: 'base64', data: '' });
    expect(codeOf(() => parsePackage(gz(doc)))).toBe('TOO_BIG');
  });

  it('refuses page.html over 5 MB', () => {
    const doc = buildDoc({ name: '', expect: '', files: [{ path: 'page.html', text: 'a'.repeat(LIMITS.maxPageHtml + 1) }] });
    expect(codeOf(() => parsePackage(gz(doc)))).toBe('HTML_TOO_BIG');
  });

  it('refuses starter data nested deeper than 20 levels and accepts 18', () => {
    const nest = (n: number) => { let v: unknown = 1; for (let i = 0; i < n; i++) v = { a: v }; return v; };
    expect(codeOf(() => parsePackage(gz({ ...base(), starterData: nest(40) })))).toBe('STARTER_DEEP');
    expect(codeOf(() => parsePackage(gz({ ...base(), starterData: nest(18) })))).toBe('ok');
  });

  it('refuses starter data over 1 MB', () => {
    expect(codeOf(() => parsePackage(gz({ ...base(), starterData: { s: 'a'.repeat(LIMITS.maxStarterData + 1) } })))).toBe('STARTER_TOO_BIG');
  });

  it('measures JSON depth ignoring brackets inside strings', () => expect(jsonDepth('{"a":"[[[[{{{{"}')).toBe(1));
});

describe('package format: connections and names', () => {
  it('refuses a page whose connection lines the real parser would drop', () => {
    // A web connection with no usable address: parseConnections drops it, so the sharer's approval would not match.
    const doc = buildDoc({ name: '', expect: '', files: [{ path: 'page.html', text: 'x' }], page: { name: 'P', connections: [{ id: 'a', kind: 'web', hosts: 'not-a-list' }] } });
    expect(codeOf(() => parsePackage(gz(doc)))).toBe('CONNECTIONS_LOST');
  });

  it('a changed helper file changes the content id', () => {
    const mk = (t: string) => buildPackage({
      id: 'money-3f9a2c', name: 'P', version: 1, pageHtml: 'x',
      pageJson: { name: 'P', programFiles: ['run.mjs', 'h.mjs'], connections: [{ id: 'c', kind: 'program', file: 'run.mjs' }] },
      programs: { 'run.mjs': 'a', 'h.mjs': t },
    }).contentId;
    expect(mk('1')).not.toBe(mk('2'));
  });

  it('refuses reserved and lookalike names', () => {
    expect(reservedProblem({ id: 'youcoded-money-3f9a2c', name: 'Money' })).toMatch(/reserved/);
    expect(reservedProblem({ id: 'money-3f9a2c', name: 'ＹouＣoded Budget' })).toMatch(/reserved/);
    expect(reservedProblem({ id: 'money-3f9a2c', name: 'My budget' })).toBeNull();
  });

  it('derives the listing meta: abilities from connection kinds, owner from the argument', () => {
    const r = parsePackage(buildPackage({
      id: 'money-3f9a2c', name: 'P', version: 1, pageHtml: 'x',
      pageJson: { name: 'P', programFiles: ['run.mjs'], connections: [{ id: 'c', kind: 'program', file: 'run.mjs' }] },
      programs: { 'run.mjs': 'a' },
    }).bytes);
    const m = deriveMeta(r, 'sam');
    expect(m.abilities).toEqual(['program']);
    expect(m.owner).toBe('sam');
  });
});

describe('package format: JSON bombs and path clashes (review 1 #11, #14)', () => {
  it('27 MB of [] is refused as TOO_BIG before JSON.parse (container count, not only depth)', () => {
    const text = '{"format":"youcoded-page","a":[' + '[],'.repeat(9_000_000) + '[]]}';
    const bomb = gzipSync(Buffer.from(text));
    const t0 = performance.now();
    expect(codeOf(() => parsePackage(bomb))).toBe('TOO_BIG');
    expect(performance.now() - t0).toBeLessThan(3000);
  });
  it('jsonShape counts containers and depth, ignoring brackets inside strings', () => {
    expect(jsonShape('{"a":[1,[2]],"b":"[[[["}')).toEqual({ depth: 3, nodes: 3 });
    expect(jsonShape('[[[[[[', 3).nodes).toBeGreaterThan(3);
  });
  it('a page.json with 300,000 containers is refused', () => {
    const c: Case = { name: 'x', expect: 'BAD_FORMAT', files: [{ path: 'page.html', text: 'x' }] };
    const doc = buildDoc(c);
    const pj = '{"name":"Money","connections":[],"x":[' + '[],'.repeat(300_000) + '[]]}';
    doc.files = doc.files.filter((f: any) => f.path !== 'page.json').concat([{ path: 'page.json', size: Buffer.byteLength(pj), encoding: 'utf8', data: pj }]);
    expect(codeOf(() => parsePackage(gz(doc)))).toBe('BAD_FORMAT');
  });
  it('pathCollision finds a file that is also a folder, in either order and ignoring case', () => {
    expect(pathCollision(['a.js', 'a.js/b.js'])).toBe('a.js/b.js');
    expect(pathCollision(['a.js/b.js', 'a.js'])).toBe('a.js');
    expect(pathCollision(['A.js', 'a.js/b.js'])).toBe('a.js/b.js');
    expect(pathCollision(['lib/a.js', 'lib/b.js', 'page.html'])).toBeNull();
  });
  it('buildPackage refuses its own output when a program path clashes (so nobody ships an uninstallable page)', () => {
    expect(() => buildPackage({ id: 'money-3f9a2c', name: 'M', version: 1, pageHtml: 'x', pageJson: { name: 'M', programFiles: ['a.js', 'a.js/b.js'], connections: [] }, programs: { 'a.js': '1', 'a.js/b.js': '2' } })).toThrow(PackageError);
  });
});

describe('review 3 #10: the marketplace twin refuses the same hidden characters', () => {
  it('uses the same character set as the app (compared as text, skipped where the marketplace checkout is absent)', () => {
    const twin = fileURLToPath(new URL('../../../wecoded-marketplace/scripts/pages/validate-package.mjs', import.meta.url));
    if (!existsSync(twin)) return;
    const m = readFileSync(twin, 'utf8').match(/export const HIDDEN_CHARS = (\/.*\/u);/);
    expect(m, 'the twin names its character set').toBeTruthy();
    expect(m![1]).toBe(PAGE_SESSION_HIDDEN_CHARS.toString());
  });
});
