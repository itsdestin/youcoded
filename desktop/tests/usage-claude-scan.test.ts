// Usage view (card #231): Claude Code's own records are counted once each, however they were written.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dayKey, UsageLedger } from '../src/main/usage-store';
import { scanClaudeRecords } from '../src/main/usage-claude-scan';

const NOW = Date.now();
let dir: string;
let projects: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-scan-'));
  projects = path.join(dir, 'projects');
  fs.mkdirSync(path.join(projects, 'p'), { recursive: true });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const reply = (id: string, out: number, over: Record<string, unknown> = {}) => JSON.stringify({
  type: 'assistant', requestId: `req-${id}`, timestamp: new Date(NOW - 1000).toISOString(),
  message: { id, model: 'claude-sonnet-5', usage: { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: out } },
  ...over,
}) + '\n';
const put = (rel: string, text: string) => {
  const f = path.join(projects, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, text);
};
const ledger = () => new UsageLedger(path.join(dir, 'usage-claude.json'), () => NOW);
const total = async (l: UsageLedger) => (await l.ready()).days[dayKey(NOW - 1000)]?.['claude-code|claude-sonnet-5'];

describe('scanClaudeRecords', () => {
  it('counts a reply written as several lines once, with its final output', async () => {
    put('p/a.jsonl', reply('m1', 3) + reply('m1', 3) + reply('m1', 40));
    const l = ledger();
    await scanClaudeRecords(projects, l, NOW);
    expect(await total(l)).toMatchObject({ in: 125, out: 40, cr: 100, cw: 20 });
  });

  it('does not count a resumed chat\u2019s copied history again', async () => {
    put('p/a.jsonl', reply('m1', 40));
    const l = ledger();
    await scanClaudeRecords(projects, l, NOW);
    put('p/b.jsonl', reply('m1', 40) + reply('m2', 7)); // the new file repeats m1
    await scanClaudeRecords(projects, l, NOW);
    expect(await total(l)).toMatchObject({ in: 250, out: 47 });
  });

  it('reads only what was added, waits for a half-written line, and survives a restart', async () => {
    const second = reply('m2', 7);
    put('p/a.jsonl', reply('m1', 40) + second.slice(0, 30));
    const l = ledger();
    await scanClaudeRecords(projects, l, NOW);
    expect(await total(l)).toMatchObject({ out: 40 });
    put('p/a.jsonl', second.slice(30));
    await scanClaudeRecords(projects, l, NOW);
    expect(await total(l)).toMatchObject({ out: 47 });
    await l.flush();
    const again = ledger();
    await scanClaudeRecords(projects, again, NOW);
    expect(await total(again)).toMatchObject({ out: 47, in: 250 });
  });

  it('counts helpers\u2019 own record files', async () => {
    put('p/a.jsonl', reply('m1', 40));
    put('p/a/subagents/agent-1.jsonl', reply('h1', 9));
    const l = ledger();
    await scanClaudeRecords(projects, l, NOW);
    expect(await total(l)).toMatchObject({ out: 49 });
  });

  it('leaves out placeholder replies, other lines and anything older than 90 days', async () => {
    put('p/a.jsonl',
      reply('m1', 40, { message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 1, output_tokens: 1 } } })
      + reply('old', 40, { timestamp: new Date(NOW - 100 * 86_400_000).toISOString() })
      + '{"type":"user","message":{"content":"\\"usage\\""}}\nnot json "usage"\n');
    const l = ledger();
    await scanClaudeRecords(projects, l, NOW);
    expect((await l.ready()).days).toEqual({});
  });
});
