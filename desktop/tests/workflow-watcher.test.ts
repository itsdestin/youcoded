// Following a running Claude Code workflow from its own record (main/workflow-watcher.ts). File shapes copied from
// Claude Code 2.1.340 (rig: test-conpty fake API, 2026-12-09): journal.jsonl lines, agent-<id>.jsonl, and the summary
// written once the run ends (a stopped run leaves its unfinished helpers with no journal line).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkflowWatcher, workflowRunDirOf, latestActionOf } from '../src/main/workflow-watcher';
import type { WorkflowProgress } from '../src/shared/workflow-plan';

let root: string;
let convo: string;
let runDir: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wfw-'));
  convo = path.join(root, 'project', 'session-1');
  runDir = path.join(convo, 'subagents', 'workflows', 'wf_abc');
  fs.mkdirSync(runDir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const journal = (o: object) => fs.appendFileSync(path.join(runDir, 'journal.jsonl'), JSON.stringify(o) + '\n');
const helperLine = (id: string, o: object) => fs.appendFileSync(path.join(runDir, `agent-${id}.jsonl`), JSON.stringify(o) + '\n');

/** A watcher whose clock is the test's: each tick() is one poll. */
function setup() {
  const sent: WorkflowProgress[] = [];
  let tickFn: (() => Promise<void>) | null = null;
  const w = new WorkflowWatcher({
    subagentsDir: path.join(convo, 'subagents'),
    emit: (_id, p) => sent.push(p),
    setRepeat: (fn) => { tickFn = fn; return 1; },
    clearRepeat: () => { tickFn = null; },
  });
  // One poll, awaited to its end (the watcher hands back the read it ran).
  const tick = async () => { await tickFn?.(); };
  return { w, sent, tick, armed: () => tickFn !== null };
}

describe('WorkflowWatcher', () => {
  it('reports each helper as it starts and finishes, with its latest action, and only when something changed', async () => {
    journal({ type: 'launched' });
    journal({ type: 'started', key: 'k1', agentId: 'a1', label: 'check:a', phase: 'Check' });
    helperLine('a1', { type: 'user', timestamp: '2026-12-09T07:00:00.000Z', message: { role: 'user', content: 'Check A' } });
    helperLine('a1', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x/notes.md' } }] } });
    const { w, sent, tick } = setup();
    w.track('tu-1', runDir);
    await tick();
    expect(sent.at(-1)?.helpers).toEqual([{
      agentId: 'a1', label: 'check:a', phase: 'Check', state: 'working', startedAt: Date.parse('2026-12-09T07:00:00.000Z'),
      lastAction: { toolName: 'Read', input: { file_path: '/x/notes.md' } },
    }]);
    const before = sent.length;
    await tick();
    expect(sent.length).toBe(before); // nothing changed: nothing sent
    journal({ type: 'result', key: 'k1', agentId: 'a1', result: { summary: 'ok' } });
    await tick();
    expect(sent.at(-1)?.helpers[0].state).toBe('done');
    w.stop();
  });

  it('reads a finished helper until its file stops growing, then leaves it alone', async () => {
    journal({ type: 'started', key: 'k1', agentId: 'a1', label: 'check:a', phase: 'Check' });
    helperLine('a1', { type: 'user', timestamp: '2026-12-09T07:00:00.000Z', message: { role: 'user', content: 'Check A' } });
    const { w, sent, tick } = setup();
    w.track('tu-1', runDir);
    await tick();
    journal({ type: 'result', key: 'k1', agentId: 'a1', result: {} });
    await tick(); // the result is seen before the helper's answer reaches its own file
    // Its answer lands just after: still read.
    helperLine('a1', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: 'All good' } }] } });
    await tick();
    await tick(); // settle: unchanged since the last read
    expect(sent.at(-1)?.helpers[0].lastAction).toEqual({ text: 'All good' });
    helperLine('a1', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/late' } }] } });
    await tick();
    expect(sent.at(-1)?.helpers[0].lastAction).toEqual({ text: 'All good' });
    w.stop();
  });

  it('keeps a letter whole when Claude Code is caught mid-way through writing it', async () => {
    // A read can end inside a multi-byte letter; decoding that piece on its own would garble the name for good.
    const line = Buffer.from(JSON.stringify({ type: 'started', key: 'k1', agentId: 'a1', label: 'vérifier:café', phase: 'Check' }) + '\n');
    const cut = line.indexOf(Buffer.from('é')) + 1; // between the two bytes of the first é
    const file = path.join(runDir, 'journal.jsonl');
    fs.writeFileSync(file, line.subarray(0, cut));
    const { w, sent, tick } = setup();
    w.track('tu-1', runDir);
    await tick();
    fs.appendFileSync(file, line.subarray(cut));
    await tick();
    expect(sent.at(-1)?.helpers.map((h) => h.label)).toEqual(['vérifier:café']);
    w.stop();
  });

  it('marks helpers still working as stopped when the run was stopped, then lets go', async () => {
    journal({ type: 'started', key: 'k1', agentId: 'a1', label: 'check:a', phase: 'Check' });
    journal({ type: 'started', key: 'k2', agentId: 'a2', label: 'check:b', phase: 'Check' });
    journal({ type: 'result', key: 'k2', agentId: 'a2', result: {} });
    fs.mkdirSync(path.join(convo, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(convo, 'workflows', 'wf_abc.json'), JSON.stringify({ runId: 'wf_abc', status: 'killed' }));
    const { w, sent, tick, armed } = setup();
    w.track('tu-1', runDir);
    await tick();
    const last = sent.at(-1)!;
    expect(last.over).toBe(true);
    expect(last.status).toBe('killed');
    expect(last.helpers.map((h) => `${h.label}:${h.state}`)).toEqual(['check:a:stopped', 'check:b:done']);
    expect(armed()).toBe(false); // the timer is gone once nothing runs
  });

  it("refuses a folder outside this conversation's workflows", async () => {
    const elsewhere = path.join(root, 'other', 'subagents', 'workflows', 'wf_x');
    fs.mkdirSync(elsewhere, { recursive: true });
    const { w, sent, tick, armed } = setup();
    w.track('tu-1', elsewhere);
    w.track('tu-2', path.join(convo, 'subagents', 'workflows', 'wf_abc', '..', '..', '..', '..', 'x'));
    await tick();
    expect(sent).toEqual([]);
    expect(armed()).toBe(false);
  });
});

describe("reading Claude Code's words", () => {
  it('finds the run folder in the launch receipt', () => {
    expect(workflowRunDirOf('Workflow launched in background. Task ID: w1\nTranscript dir: /p/s/subagents/workflows/wf_1\nScript file: /p/x.js')).toBe('/p/s/subagents/workflows/wf_1');
    expect(workflowRunDirOf('something else')).toBeNull();
  });
  it('names the last action, skipping the hand-back of the answer', () => {
    const tail = [
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at it.\nAll done here.' }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'StructuredOutput', input: {} }] } }),
    ].join('\n');
    expect(latestActionOf(tail)).toEqual({ text: 'All done here.' });
  });
  // Seen on Claude Code 2.1.340 (2026-12-09): a workflow helper ends with a SubagentHandback call carrying its
  // answer. The card showed the bare tool name "SubagentHandback" under every finished helper.
  it("shows the answer a helper hands back, never the hand-back's name", () => {
    const tail = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: '\nfinished\n\nNote: extra detail.' } }] } });
    expect(latestActionOf(tail)).toEqual({ text: 'finished' });
    const empty = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'SubagentHandback', input: {} }] } });
    expect(latestActionOf(empty)).toBeUndefined();
  });
});
