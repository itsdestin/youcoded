import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative, sep } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertScopeIsPopulated, stripComments } from './helpers/guard-scope';

/** The phone's backend is packed into a few files (app/runtime/bundle-backend.mjs). What only fails on a phone is
 *  checked here: a worker with no file at the path its starter computes, and a worker that would start the backend. */
const SRC = join(__dirname, '..', 'src');
const SCRIPT = join(__dirname, '..', '..', 'app', 'runtime', 'bundle-backend.mjs');
const dist = mkdtempSync(join(tmpdir(), 'yc-bundle-'));
let files: string[] = [];
let entries: string[] = [];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) { if (abs !== join(SRC, 'main', 'harness', 'eval')) sources(abs, out); } else if (name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

beforeAll(async () => {
  const mod = await import(/* @vite-ignore */ pathToFileURL(SCRIPT).href) as { ENTRIES: string[]; bundleBackend(d: string): Promise<{ files: { fileName: string }[] }> };
  entries = mod.ENTRIES;
  files = (await mod.bundleBackend(dist)).files.map((f) => f.fileName);
}, 60_000);
afterAll(() => rmSync(dist, { recursive: true, force: true }));

describe('the phone backend bundle', () => {
  it('has every worker thread at the path its starter computes', () => {
    const all = sources(join(SRC, 'main'));
    assertScopeIsPopulated(all, 200);
    const wanted = all.flatMap((f) => {
      const text = stripComments(readFileSync(f, 'utf8'));
      // Electron utility processes (voice, the browser) do not exist on a phone.
      if (!/new Worker\(/.test(text)) return [];
      return [...text.matchAll(/__dirname, '([\w-]+\.js)'/g)].map((m) => relative(SRC, join(dirname(f), m[1])).split(sep).join('/'));
    });
    expect(wanted.length).toBeGreaterThanOrEqual(8);
    expect(wanted.filter((w) => !existsSync(join(dist, w)))).toEqual([]);
  });

  it('is few files: what a first launch has to write', () => {
    expect(files.length).toBeLessThan(80);
    expect(entries.length).toBeGreaterThan(5);
  });

  it('starts through a small file, so the compile cache is on before the big one loads', () => {
    const starter = readFileSync(join(dist, 'main/headless/headless-main.js'), 'utf8');
    expect(starter.length).toBeLessThan(1_000);
    expect(starter.indexOf('enableCompileCache')).toBeLessThan(starter.indexOf("require('./headless-app.js')"));
  });

  it('no package is looked up in a way only a computer can answer', () => {
    const hidden = files.filter((f) => f.endsWith('.js')).flatMap((f) => [...readFileSync(join(dist, f), 'utf8').matchAll(/createRequire\)?\([^\n]*?\)\(\s*"[^".]+"\s*\)/g)].map((m) => `${f}: ${m[0]}`));
    expect(hidden).toEqual([]);
  });

  it('no worker loads the main entry', () => {
    const reach = (file: string, seen = new Set<string>()): Set<string> => {
      if (seen.has(file)) return seen;
      seen.add(file);
      for (const m of readFileSync(file, 'utf8').matchAll(/require\("(\.[^"]+\.js)"\)/g)) {
        const next = join(dirname(file), m[1]);
        if (existsSync(next)) reach(next, seen);
      }
      return seen;
    };
    for (const e of entries.filter((x) => !x.includes('headless'))) {
      expect([...reach(join(dist, e.replace(/\.ts$/, '.js')))].filter((f) => f.includes('headless-app')), e).toEqual([]);
    }
  });
});
