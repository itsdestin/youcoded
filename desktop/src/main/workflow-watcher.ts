// Follows a running Claude Code workflow by reading (only) its own record in
// `<conversation>/subagents/workflows/<runId>/`: `journal.jsonl` and each helper's `agent-<id>.jsonl`.
// The timer lives only while a run does; reads are async and incremental. Shapes: docs/cc-dependencies.md.
import fs from 'fs';
import path from 'path';
import type { WorkflowHelperProgress, WorkflowProgress } from '../shared/workflow-plan';

const WORKFLOW_POLL_MS = 1000;
/** Most of a helper's file read for its latest action. */
const TAIL_BYTES = 64 * 1024;
/** Most of a journal read in one tick (its result lines carry each helper's report and can be large). */
const JOURNAL_STEP_BYTES = 4 * 1024 * 1024;
/** Most runs followed per conversation at once, to bound a runaway. */
const MAX_RUNS = 8;
/** Tool fields worth naming in a helper's latest action; each cut to this length. */
const ACTION_FIELDS = ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt', 'skill'];
const FIELD_MAX = 160;

/** A helper as reported, plus how much of its transcript was read and whether it is finished AND read for the last time. */
type HelperState = WorkflowHelperProgress & { size: number; finishedRead?: boolean; settled?: boolean };
interface Run {
  toolUseId: string;
  runId: string;
  dir: string;
  journalOffset: number;
  /** The unfinished last line, as BYTES: a read can end inside a multi-byte letter. */
  journalCarry: Buffer;
  helpers: Map<string, HelperState>;
  byKey: Map<string, string>;
  lastSent: string;
  ending: boolean;
}

export interface WorkflowWatcherOptions {
  /** The conversation's `subagents` folder; only run folders inside its `workflows/` are ever followed. */
  subagentsDir: string;
  emit(toolUseId: string, progress: WorkflowProgress): void;
  /** Runs `fn` every `ms`; `fn` returns the read it started (a test awaits it). */
  setRepeat?(fn: () => Promise<void>, ms: number): unknown;
  clearRepeat?(handle: unknown): void;
}

/** The run folder a Workflow launch receipt names ("Transcript dir: <path>"), or null. */
export function workflowRunDirOf(receipt: string): string | null {
  const m = /Transcript dir:\s*(\S+)/.exec(receipt);
  return m ? m[1].trim() : null;
}

/** A helper's latest action from the end of its transcript: its last tool call, else its last words. */
export function latestActionOf(tail: string): WorkflowHelperProgress['lastAction'] | undefined {
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.includes('"assistant"')) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    const content = d?.message?.role === 'assistant' ? d.message.content : null;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const b = content[j];
      // SubagentHandback (Claude Code 2.1.340) hands a helper's answer back: show its first line, not the tool name.
      if (b?.type === 'tool_use' && b.name === 'SubagentHandback') {
        const first = typeof b.input?.message === 'string' ? b.input.message.split('\n').find((l: string) => l.trim()) : undefined;
        if (first) return { text: first.trim().slice(0, FIELD_MAX) };
        continue;
      }
      // StructuredOutput is how a helper hands back its answer: not an action worth naming.
      if (b?.type === 'tool_use' && typeof b.name === 'string' && b.name !== 'StructuredOutput') {
        const input: Record<string, string> = {};
        for (const k of ACTION_FIELDS) if (typeof b.input?.[k] === 'string') input[k] = b.input[k].slice(0, FIELD_MAX);
        return { toolName: b.name, input };
      }
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const last = b.text.trim().split('\n').filter((l: string) => l.trim()).pop() ?? '';
        return { text: last.slice(0, FIELD_MAX) };
      }
    }
  }
  return undefined;
}

function timeOf(line: string): number | undefined {
  try { const t = Date.parse(JSON.parse(line)?.timestamp); return Number.isFinite(t) ? t : undefined; } catch { return undefined; }
}

async function readBytes(file: string, start: number, length: number): Promise<Buffer> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally { await fh.close(); }
}
const readRange = async (file: string, start: number, length: number): Promise<string> => (await readBytes(file, start, length)).toString('utf8');

export class WorkflowWatcher {
  private runs = new Map<string, Run>();
  private timer: unknown = null;
  /** The read in progress: a second trigger joins it instead of stacking another. */
  private current: Promise<void> | null = null;
  private stopped = false;
  private readonly root: string;

  constructor(private readonly opts: WorkflowWatcherOptions) {
    this.root = path.resolve(opts.subagentsDir, 'workflows') + path.sep;
  }

  /** Start following the run a Workflow call launched. A folder outside this conversation's workflows is refused. */
  track(toolUseId: string, runDir: string): void {
    if (this.stopped || this.runs.has(toolUseId) || this.runs.size >= MAX_RUNS) return;
    const dir = path.resolve(runDir);
    if (!(dir + path.sep).startsWith(this.root) || path.dirname(dir) + path.sep !== this.root) return;
    this.runs.set(toolUseId, {
      toolUseId, runId: path.basename(dir), dir, journalOffset: 0, journalCarry: Buffer.alloc(0), helpers: new Map(), byKey: new Map(), lastSent: '', ending: false,
    });
    this.arm();
    void this.tick();
  }

  /** The run ended (Claude Code's notice arrived): one last read, then let it go. */
  end(toolUseId: string): void {
    const run = this.runs.get(toolUseId);
    if (!run) return;
    run.ending = true;
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.runs.clear();
    this.disarm();
  }

  private arm(): void {
    if (this.timer !== null || this.runs.size === 0) return;
    const set = this.opts.setRepeat ?? ((fn: () => Promise<void>, ms: number) => { const h = setInterval(() => { void fn(); }, ms); h.unref?.(); return h; });
    this.timer = set(() => this.tick(), WORKFLOW_POLL_MS);
  }

  private disarm(): void {
    if (this.timer === null) return;
    (this.opts.clearRepeat ?? ((h: unknown) => clearInterval(h as NodeJS.Timeout)))(this.timer);
    this.timer = null;
  }

  /** One read of every followed run. Serialized: a slow disk never stacks ticks. */
  private tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.current) this.current = this.readAll().finally(() => { this.current = null; });
    return this.current;
  }

  private async readAll(): Promise<void> {
    try {
      for (const run of [...this.runs.values()]) {
        try { await this.read(run); } catch { /* benign: a file mid-write or gone; the next tick reads it again */ }
        if (this.stopped) return;
        if (run.ending) this.runs.delete(run.toolUseId);
      }
    } finally {
      if (this.runs.size === 0) this.disarm();
    }
  }

  private async read(run: Run): Promise<void> {
    const journal = path.join(run.dir, 'journal.jsonl');
    let size = 0;
    try { size = (await fs.promises.stat(journal)).size; } catch { return; }
    if (size > run.journalOffset) {
      const length = Math.min(size - run.journalOffset, JOURNAL_STEP_BYTES);
      const chunk = Buffer.concat([run.journalCarry, await readBytes(journal, run.journalOffset, length)]);
      run.journalOffset += length;
      // Decode only up to the last whole line; the rest waits as bytes for the next read.
      const end = chunk.lastIndexOf(0x0a) + 1;
      run.journalCarry = chunk.subarray(end);
      for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) if (line) this.applyJournalLine(run, line);
    }
    // Claude Code writes the run's summary file when it is over (finished, failed or stopped).
    const summary = path.join(path.dirname(path.dirname(path.dirname(run.dir))), 'workflows', `${run.runId}.json`);
    let over = false;
    let status: string | undefined;
    try {
      // Can be large (script and result), but Claude Code writes it exactly once.
      const d = JSON.parse(await fs.promises.readFile(summary, 'utf8'));
      over = true;
      if (typeof d?.status === 'string') status = d.status;
    } catch { /* benign: no summary yet (still running) or mid-write; the next tick reads it */ }
    if (over) {
      run.ending = true;
      // A stopped or failed run leaves its unfinished helpers with no journal line: they did not finish.
      for (const h of run.helpers.values()) if (h.state === 'working') { h.state = status === 'failed' ? 'failed' : 'stopped'; h.endedAt ??= Date.now(); }
    }
    // A settled helper gains no new action, so its file is not checked again.
    for (const h of run.helpers.values()) if (!h.settled) await this.readHelper(run, h);
    const progress: WorkflowProgress = {
      runId: run.runId,
      helpers: [...run.helpers.values()].map((h) => ({
        agentId: h.agentId, label: h.label, state: h.state,
        ...(h.phase ? { phase: h.phase } : {}), ...(h.startedAt ? { startedAt: h.startedAt } : {}),
        ...(h.endedAt ? { endedAt: h.endedAt } : {}), ...(h.lastAction ? { lastAction: h.lastAction } : {}),
      })),
      ...(over ? { over: true } : {}),
      ...(status ? { status } : {}),
    };
    const sent = JSON.stringify(progress);
    if (sent === run.lastSent) return;
    run.lastSent = sent;
    this.opts.emit(run.toolUseId, progress);
  }

  private applyJournalLine(run: Run, line: string): void {
    if (!line.trim()) return;
    let d: any;
    try { d = JSON.parse(line); } catch { return; }
    const agentId = typeof d?.agentId === 'string' ? d.agentId : (typeof d?.key === 'string' ? run.byKey.get(d.key) : undefined);
    if (d?.type === 'started' && agentId && /^[A-Za-z0-9_-]+$/.test(agentId)) {
      if (typeof d.key === 'string') run.byKey.set(d.key, agentId);
      const prior = run.helpers.get(agentId);
      run.helpers.set(agentId, {
        agentId, label: typeof d.label === 'string' && d.label ? d.label : 'specialist',
        ...(typeof d.phase === 'string' && d.phase ? { phase: d.phase } : {}),
        state: 'working', size: prior?.size ?? -1, ...(prior?.startedAt ? { startedAt: prior.startedAt } : {}),
      });
      return;
    }
    const h = agentId ? run.helpers.get(agentId) : undefined;
    if (!h) return;
    if (d?.type === 'result') { h.state = 'done'; h.endedAt ??= Date.now(); }
    else if (d?.type === 'failed') { h.state = 'failed'; h.endedAt ??= Date.now(); }
  }

  private async readHelper(run: Run, h: HelperState): Promise<void> {
    const file = path.join(run.dir, `agent-${h.agentId}.jsonl`);
    let st: fs.Stats;
    try { st = await fs.promises.stat(file); } catch { return; }
    if (h.startedAt === undefined) {
      const head = await readRange(file, 0, Math.min(st.size, 4096));
      h.startedAt = timeOf(head.split('\n')[0]) ?? st.birthtimeMs ?? Date.now();
    }
    if (h.state !== 'working' && h.endedAt !== undefined) h.endedAt = Math.min(h.endedAt, st.mtimeMs || h.endedAt);
    if (st.size === h.size) {
      // Settle only after an extra unchanged tick: the journal's result line can land before the helper's last
      // transcript line.
      if (h.state !== 'working') { if (h.finishedRead) h.settled = true; else h.finishedRead = true; }
      return;
    }
    h.size = st.size;
    const start = Math.max(0, st.size - TAIL_BYTES);
    const tail = await readRange(file, start, st.size - start);
    const action = latestActionOf(start > 0 ? tail.slice(tail.indexOf('\n') + 1) : tail);
    if (action) h.lastAction = action;
  }
}
