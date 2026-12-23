// The search channel's states (index building, failed, stale) and the worker it runs in, compiled for real.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { runSearchWorker, searchConversations } from '../src/main/chatsearch-index/search-service';
import { encodeTurnLine } from '../src/main/chatsearch-index/index-format';

const hit = { id: 'a', provider: 'claude' as const, tier: 0 as const, snippet: 's', anchor: 's' };
const deps = (over: { files?: number; building?: boolean; error?: string | null; stale?: boolean; fail?: string } = {}) => ({
  run: vi.fn(async () => (over.fail ? { ok: false as const, error: over.fail } : { ok: true as const, hits: over.files === 0 ? [] : [hit], files: over.files ?? 2 })),
  state: () => ({ building: over.building ?? false, error: over.error ?? null }),
  freshen: () => over.stale ?? false,
  dir: () => '/nowhere',
});

describe('searchConversations', () => {
  it('refuses a non-string and does not scan for one letter', async () => {
    const d = deps();
    expect(await searchConversations(42, d)).toMatchObject({ ok: false });
    expect(await searchConversations('a', d)).toEqual({ ok: true, hits: [], building: false });
    expect(d.run).not.toHaveBeenCalled();
  });
  it('passes hits through and says when older chats are still being read', async () => {
    expect(await searchConversations('word', deps({ building: true }))).toEqual({ ok: true, hits: [hit], building: true });
    expect(await searchConversations('word', deps({ stale: true }))).toEqual({ ok: true, hits: [hit], building: false, stale: true });
  });
  it('reports a failed scan, and a failed first build as a failure rather than no matches', async () => {
    expect(await searchConversations('word', deps({ fail: 'EACCES' }))).toEqual({ ok: false, error: 'EACCES' });
    expect(await searchConversations('word', deps({ files: 0, error: 'disk full' }))).toEqual({ ok: false, error: 'disk full' });
    expect(await searchConversations('word', deps({ files: 0 }))).toEqual({ ok: true, hits: [], building: false });
  });
});

describe('search worker', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-search-worker-test-'));
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  // WHY compile the real graph: a mocked Worker cannot catch a missing sibling or an Electron import in the thread.
  it('answers from the turns files on its own thread', async () => {
    const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
    const out = path.join(tmp, 'compiled');
    const done = new Set<string>();
    const compile = (source: string): string => {
      const target = path.join(out, path.relative(sourceRoot, source).replace(/\.ts$/, '.js'));
      if (done.has(source)) return target;
      done.add(source);
      const code = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      }).outputText;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, code);
      for (const m of code.matchAll(/require\(["'](\.[^"']+)["']\)/g)) compile(path.resolve(path.dirname(source), m[1] + '.ts'));
      return target;
    };
    const entry = compile(path.join(sourceRoot, 'main/chatsearch-index/search-worker.ts'));
    fs.writeFileSync(path.join(tmp, 'claude-turns.jsonl'), encodeTurnLine({ conversationId: 'c1', turn: 1, ts: '', text: 'the printer jams' }) + '\n');
    const reply = await runSearchWorker({ dir: tmp, query: 'printer' }, entry);
    expect(reply).toMatchObject({ ok: true, files: 1, hits: [{ id: 'c1', tier: 0 }] });
  });
});
