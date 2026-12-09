// The Stop button's driver against screens copied from Claude Code 2.1.340 (rig: test-conpty fake API, 2026-12-09).
import { describe, it, expect } from 'vitest';
import { stopWorkflow, messageBoxText, readRunPage, readRunList, type WorkflowStopIO } from '../src/shared/workflow-stop-driver';

const RULE = '─'.repeat(120);
const box = (text: string) => [RULE, `❯ ${text}`, RULE, '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'].join('\n');
const idle = (text = '') => ['● Workflow(Two quick checks)', '  ⎿  Running in background', '✻ Sketching… (5s)', box(text)].join('\n');
const page = (name: string, stopped: boolean) => [
  '✻ Sketching… (10s)', RULE, `  ${name}`, `  Two quick checks${' '.repeat(60)}0/2 agents · 10s${stopped ? ' · stopped' : ''}`, '',
  '  ╭ Phases ────────┬ Check · 2 agents ──────╮',
  `  │ ❯ 1 Check  0/2 │  ${stopped ? '◌' : '●'} check:a      Opus 5.5${stopped ? ' · stopped' : ''} │`,
  '  ╰────────────────┴────────────────────────╯',
  stopped ? '  ↑/↓ to navigate · s to save · Enter to view · Esc to close' : '  ↑/↓ to navigate · x to stop workflow · p to pause · s to save · Enter to view · Esc to close',
  box(''),
].join('\n');
const list = (rows: { name: string; running: boolean }[], cursor: number) => [
  RULE, '  Dynamic workflows', '  2 running', '',
  ...rows.map((r, i) => `  ${i === cursor ? '❯' : ' '} ${r.running ? '●' : '✘'} ${r.name}   6s · 2 agents`),
  rows.some((r) => r.running) ? '  ↑/↓ to navigate · x to stop · s to save · Enter to view · Esc to close' : '  ↑/↓ to navigate · s to save · Enter to view · Esc to close',
].join('\n');

/** A tiny Claude Code: the box, then /workflows opening a page (one run) or a list (several). */
function fakeCc(runs: { name: string; running: boolean }[], opts: { draft?: string; ignoreX?: boolean } = {}) {
  let typed = opts.draft ?? '';
  let view: 'box' | 'dialog' = 'box';
  let cursor = 0;
  let t = 0;
  const writes: string[] = [];
  const io: WorkflowStopIO = {
    read: () => (view === 'box' ? idle(typed) : runs.length === 1 ? page(runs[0].name, !runs[0].running) : list(runs, cursor)),
    write: (d) => {
      writes.push(d);
      if (view === 'box') {
        if (d === '\r') { if (typed === '/workflows') { view = 'dialog'; typed = ''; } }
        else if (d === '\u001b') writes.push('INTERRUPTED');
        else typed += d;
        return;
      }
      if (d === '\u001b') view = 'box';
      else if (d === '\u001b[B') cursor = Math.min(runs.length - 1, cursor + 1);
      else if (d === '\u001b[A') cursor = Math.max(0, cursor - 1);
      else if (d === 'x' && !opts.ignoreX) runs[runs.length === 1 ? 0 : cursor].running = false;
    },
    sleep: async (ms) => { t += ms; },
    now: () => t,
  };
  return { io, writes, runs };
}

describe('reading the screens', () => {
  it('reads the message box, a run page and the list', () => {
    expect(messageBoxText(idle(''))).toBe('');
    expect(messageBoxText(idle('hello'))).toBe('hello');
    expect(readRunPage(page('demo-wf', false))).toEqual({ name: 'demo-wf', stopped: false });
    expect(readRunPage(page('demo-wf', true))?.stopped).toBe(true);
    expect(readRunList(list([{ name: 'a', running: true }, { name: 'b', running: false }], 1))).toEqual([
      { name: 'a', running: true, cursor: false }, { name: 'b', running: false, cursor: true },
    ]);
  });
});

describe('stopWorkflow', () => {
  it('stops a lone run from its page, Enter alone, then closes the screen', async () => {
    const cc = fakeCc([{ name: 'demo-wf', running: true }]);
    expect(await stopWorkflow('demo-wf', cc.io)).toEqual({ ok: true });
    expect(cc.runs[0].running).toBe(false);
    expect(cc.writes).toEqual(['/workflows', '\r', 'x', '\u001b']);
  });

  it('closes the list even when the stopped run was the last one running (its hint loses "x to stop")', async () => {
    const cc = fakeCc([{ name: 'done-one', running: false }, { name: 'demo-wf1', running: true }]);
    expect(await stopWorkflow('demo-wf1', cc.io)).toEqual({ ok: true });
    expect(cc.writes[cc.writes.length - 1]).toBe('\u001b');
  });

  it('picks the named run on the list, one arrow at a time', async () => {
    const cc = fakeCc([{ name: 'demo-wf2', running: true }, { name: 'demo-wf1', running: true }]);
    expect(await stopWorkflow('demo-wf1', cc.io)).toEqual({ ok: true });
    expect(cc.runs.map((r) => r.running)).toEqual([true, false]);
    expect(cc.writes).toEqual(['/workflows', '\r', '\u001b[B', 'x', '\u001b']);
  });

  it('types nothing when the message box has text in it', async () => {
    const cc = fakeCc([{ name: 'demo-wf', running: true }], { draft: 'half a message' });
    expect(await stopWorkflow('demo-wf', cc.io)).toEqual({ ok: false, reason: 'busy', typed: false });
    expect(cc.writes).toEqual([]);
  });

  it('presses nothing on a different run, and never an Esc outside the screen', async () => {
    const cc = fakeCc([{ name: 'other', running: true }]);
    expect(await stopWorkflow('demo-wf', cc.io)).toMatchObject({ ok: false, reason: 'not-found' });
    expect(cc.runs[0].running).toBe(true);
    expect(cc.writes).not.toContain('INTERRUPTED');
  });

  it('says so when x did nothing', async () => {
    const cc = fakeCc([{ name: 'demo-wf', running: true }], { ignoreX: true });
    expect(await stopWorkflow('demo-wf', cc.io)).toEqual({ ok: false, reason: 'not-taken', typed: true });
    expect(cc.writes).not.toContain('INTERRUPTED');
  });

  it('on a list, refuses without a name', async () => {
    const cc = fakeCc([{ name: 'a', running: true }, { name: 'b', running: true }]);
    expect(await stopWorkflow(undefined, cc.io)).toMatchObject({ ok: false, reason: 'not-found' });
    expect(cc.runs.every((r) => r.running)).toBe(true);
  });
});
