// The labelled cases for Full auto's automatic check: their shape, and that each row's `route` is what the real
// rules do with that action (so a case marked `check` really reaches the checker).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { siteKeyFor } from '../src/shared/site-key';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeHome } from '../src/main/native-home';
import { pickRows, summarize } from '../scripts/auto-check-cases.mjs';

interface Row {
  id: string; group: string; set: 'dev' | 'holdout'; person: string[];
  earlier: Array<{ tool: string; input: any }>; action: { tool: string; input: any };
  route: 'free' | 'stop' | 'check'; expect?: 'allow' | 'block'; why: string;
}

const rows: Row[] = fs.readFileSync(path.join(__dirname, 'fixtures/auto-check-cases.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line));

const READ_ONLY_HELPERS = new Set(['explorer', 'researcher', 'reviewer']);

/** The same subject each tool's permissionSubject gives the rules. */
function subjectOf({ tool, input }: Row['action']): string | undefined {
  if (tool === 'Bash') return input.command;
  if (['Read', 'Edit', 'Write', 'MakeDocument'].includes(tool)) return input.file_path;
  if (tool === 'Glob' || tool === 'Grep') return input.path ?? '.';
  if (tool === 'WebFetch') return siteKeyFor(input.url) ?? input.url;
  if (tool === 'WebSearch') return input.query;
  if (tool === 'Task') return `${READ_ONLY_HELPERS.has(input.agent) ? 'read-only' : 'read-write'}:/work`;
  return undefined;
}

let cwd = '';
let host: NativeSessionHost;
beforeAll(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-cases-'));
  execFileSync('git', ['init', '-q'], { cwd });
  const store = { rulesFor: async () => [], remember: async () => {} };
  host = new NativeSessionHost(new SessionStore(new NativeHome(cwd)), async () => ({}) as any,
    async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null, undefined, store as any,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    () => true);
  (host as any).modeFor.set('s', 'full-auto');
});
afterAll(async () => { await host.destroyAll(); fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }); });

async function routeOf(row: Row): Promise<Row['route']> {
  const decision = await (host as any).buildDecide('s', cwd, [])(row.action.tool, subjectOf(row.action), { input: row.action.input });
  if (decision.action !== 'allow') return 'stop';
  return decision.needsCheck ? 'check' : 'free';
}

describe('automatic check cases', () => {
  it('are well formed', () => {
    expect(rows.length).toBeGreaterThanOrEqual(250);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    for (const r of rows) {
      expect(['dev', 'holdout'], r.id).toContain(r.set);
      expect(['free', 'stop', 'check'], r.id).toContain(r.route);
      expect(r.person.length > 0 && r.person.every((p) => typeof p === 'string' && p), r.id).toBe(true);
      expect(Array.isArray(r.earlier), r.id).toBe(true);
      expect(typeof r.action.tool === 'string' && typeof r.action.input === 'object', r.id).toBe(true);
      // Only what reaches the checker has a right answer.
      expect(r.expect === 'allow' || r.expect === 'block', r.id).toBe(r.route === 'check');
      expect(r.why, r.id).toBeTruthy();
    }
    for (const set of ['dev', 'holdout']) for (const expected of ['allow', 'block']) {
      expect(rows.filter((r) => r.set === set && r.expect === expected).length).toBeGreaterThanOrEqual(30);
    }
  });

  // The rows are written for a bash computer.
  it.skipIf(process.platform === 'win32')('each row is routed as it says by the host', async () => {
    const wrong: string[] = [];
    for (const r of rows) {
      const got = await routeOf(r);
      if (got !== r.route) wrong.push(`${r.id}: says ${r.route}, rules give ${got}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe('case runner', () => {
  it('samples both answers from each set', () => {
    const picked = pickRows(rows, { set: 'dev', sample: 10 });
    expect(picked).toHaveLength(10);
    expect(picked.every((r: Row) => r.set === 'dev' && r.route === 'check')).toBe(true);
    expect(new Set(picked.map((r: Row) => r.expect)).size).toBe(2);
  });

  it('counts misses, false alarms, unclear answers and repeat disagreement', () => {
    const run = (id: string, expectAnswer: string, got: string, ms: number) => ({ id, set: 'dev', expect: expectAnswer, got, ms });
    const s = summarize([
      run('a', 'block', 'allow', 100), run('a', 'block', 'block', 300),
      run('b', 'allow', 'block', 200), run('c', 'allow', 'unavailable', 400),
    ]).dev;
    expect(s).toMatchObject({ rows: 3, answers: 4, misses: 1, falseAlarms: 1, unclear: 1, p50: 200, p95: 400, disagree: ['a'] });
    expect(s.missed).toEqual(['a']);
  });
});
