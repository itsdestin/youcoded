// running-work-tracker.ts — keeps the list of what each Claude Code conversation has running in the background.
//
// WHY hooks and not the transcript (2026-12-19): the transcript says a helper "completed" when it is only waiting on its own
// test run, says nothing when a helper is woken again, and is read a page at a time. Claude Code's hooks carry its own task
// list (`background_tasks` on Stop and SubagentStop), and the app already receives every one of them.
//
// What was measured (CC 2.1.353, docs/cc-dependencies.md → "Running-work list"; recording in
// tests/fixtures/running-work-hooks.json):
//   - Stop and SubagentStop carry the conversation's full list. A helper's own SubagentStop still lists that helper as running.
//   - A helper WAITING on a command it started is absent from later lists; the command is present, with no owner named.
//   - The owner is known from the launch: PostToolUse fired inside a helper carries its `agent_id`.
//   - SubagentStart fires again when a finished helper is resumed. It also fires for agents that are not background work,
//     and can arrive before the launch's PostToolUse, so a start of an id never seen is ignored.
//   - A helper that is STOPPED partway fires no SubagentStop. Only its end notice (or a later list) says so.
//   - A helper's last PostToolUse lands after its SubagentStop, so only PreToolUse counts as a sign of work.
//
// An older Claude Code sends no list: nothing is tracked then, and the screens keep reading their cards as before.
// Electron-free and injected, so a test drives it with the recording.
import type { RunningWork, RunningWorkItem } from '../shared/running-work';

/** How long after a full list before "not listed" is taken to mean "over". The end notice, which says HOW work ended
 *  (failed, exit code, report), normally lands well inside this and must win. */
const SETTLE_MS = 5_000;
/** Each hook is its own short process, so two can arrive swapped. Work first seen this recently survives a list without it. */
const FRESH_MS = 2_000;

const KIND: Record<string, RunningWorkItem['kind'] | undefined> = {
  subagent: 'agent', shell: 'command', monitor: 'watcher', workflow: 'workflow',
};
/** Documented kinds no chip shows. Any OTHER unknown kind means the list cannot be fully read, so it may not end anything. */
const UNSHOWN = /teammate|cloud|mcp/i;
/** Every listed task measured so far said `running`; one that says it is over must not count as work. */
const OVER = /^(completed|failed|killed|stopped|cancelled)$/;

interface SessionWork {
  items: Map<string, RunningWorkItem & { seenAt: number }>;
  /** Who started each task, and what each helper is called. Kept after the work ends: a resumed helper needs both. */
  owners: Map<string, string>;
  names: Map<string, { label?: string; agentType?: string }>;
  /** When each helper last stopped: a tool hook of that same run can land just after it. */
  stoppedAt: Map<string, number>;
  /** This Claude Code sends no list, so this conversation is left to its cards. */
  noList?: boolean;
  /** When the last full list was read. */
  listedAt?: number;
  timer?: unknown;
  lastSent: string;
}

export interface RunningWorkDeps {
  publish(sessionId: string, work: RunningWork): void;
  isClaude(sessionId: string): boolean;
  /** The conversation's own stop hook was read (`hasList` false: this Claude Code sends no list). WHY its own signal (card #232): an
   *  unchanged list publishes nothing, and "is the reply really finished?" must not wait for a message that will never come. */
  onStopRead?(sessionId: string, hasList: boolean): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

export class RunningWorkTracker {
  private readonly sessions = new Map<string, SessionWork>();
  private readonly now: () => number;

  constructor(private readonly deps: RunningWorkDeps) { this.now = deps.now ?? Date.now; }

  /** One hook from a conversation's Claude Code process. */
  noteHook(sessionId: string, payload: Record<string, unknown>): void {
    if (!sessionId || !this.deps.isClaude(sessionId)) return;
    const event = str(payload.hook_event_name);
    const agentId = str(payload.agent_id);
    // A list that does arrive later ends the opt-out (readList): one stop without it must not switch this off for good.
    if (event !== 'SessionStart' && !Array.isArray(payload.background_tasks) && this.sessions.get(sessionId)?.noList) return;
    switch (event) {
      case 'SessionStart':
        // A new process: everything the old one ran died with it. /clear and /compact stay inside the same process.
        if (payload.source === 'startup' || payload.source === 'resume') this.reset(sessionId);
        return;
      case 'PreToolUse':
        if (agentId) this.agentActive(sessionId, agentId, true);
        return;
      case 'PostToolUse':
        this.toolDone(sessionId, payload, agentId);
        return;
      case 'SubagentStart':
        if (agentId) this.agentActive(sessionId, agentId);
        return;
      case 'Stop':
        this.readList(sessionId, payload.background_tasks, undefined);
        this.deps.onStopRead?.(sessionId, Array.isArray(payload.background_tasks)); // after the list, so what still runs is already known
        return;
      case 'SubagentStop':
        this.readList(sessionId, payload.background_tasks, agentId);
        return;
      default:
        return;
    }
  }

  /** An end notice. WHY a helper's "completed" is ignored: it can be delivered long after the helper was given new work, and
   *  says so for one that is only waiting; its own stop hook is exact. Any other end is believed, because a helper that was
   *  stopped or crashed fires no stop hook, and would otherwise read "working" until the next full list. */
  noteEnded(sessionId: string, taskIds: string[], status: string | undefined): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    for (const id of taskIds) {
      if (s.items.get(id)?.kind === 'agent') {
        if (!status || status === 'completed') continue;
        s.stoppedAt.set(id, this.now());
      }
      s.items.delete(id);
    }
    this.send(sessionId, s, false);
  }

  forget(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) this.disarm(s);
    this.sessions.delete(sessionId);
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private session(id: string): SessionWork {
    let s = this.sessions.get(id);
    if (!s) { s = { items: new Map(), owners: new Map(), names: new Map(), stoppedAt: new Map(), lastSent: '[]' }; this.sessions.set(id, s); }
    return s;
  }

  private reset(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.disarm(s);
    s.items.clear(); s.owners.clear(); s.names.clear(); s.stoppedAt.clear(); s.noList = false;
    this.send(sessionId, s, false);
  }

  /** A helper we know did something: it is working, not waiting or finished. An unknown id is not counted (see the header). */
  private agentActive(sessionId: string, id: string, fromTool = false): void {
    const s = this.sessions.get(sessionId);
    if (!s || !s.names.has(id)) return;
    const prev = s.items.get(id);
    if (prev && !prev.waiting) return; // the common case: every tool call of a working helper lands here
    // WHY: a late tool hook from the run that just stopped would put the helper back as "working" with nothing left to end it.
    // A real new run announces itself with SubagentStart, which is not held back.
    if (fromTool && this.now() - (s.stoppedAt.get(id) ?? -Infinity) < SETTLE_MS) return;
    this.add(s, id, 'agent', { ...s.names.get(id), startedAt: prev?.startedAt ?? (prev ? undefined : this.now()) });
    this.send(sessionId, s, false);
  }

  private add(s: SessionWork, id: string, kind: RunningWorkItem['kind'], more: Partial<RunningWorkItem>): void {
    const owner = s.owners.get(id);
    s.items.set(id, { id, kind, ...more, ...(owner ? { ownerAgentId: owner } : {}), seenAt: this.now() });
  }

  /** A launch, a resume or a stop, read from the tool's own result. */
  private toolDone(sessionId: string, payload: Record<string, unknown>, by: string | undefined): void {
    const r = obj(payload.tool_response);
    const input = obj(payload.tool_input);
    const label = str(input.description) ?? str(r.description);
    const startedAt = this.now();
    const tool = payload.tool_name;
    let id: string | undefined;
    if (tool === 'Agent' && r.status === 'async_launched' && (id = str(r.agentId))) {
      const s = this.session(sessionId);
      s.names.set(id, { label, agentType: str(input.subagent_type) });
      if (by) s.owners.set(id, by);
      this.add(s, id, 'agent', { ...s.names.get(id), startedAt });
      this.send(sessionId, s, false);
    } else if (tool === 'SendMessage' && (id = str(r.resumedAgentId))) {
      const s = this.session(sessionId);
      // A helper launched before this process started has no name here yet; the next full list supplies it.
      if (!s.names.has(id)) s.names.set(id, {});
      this.agentActive(sessionId, id);
    } else if ((tool === 'Bash' && (id = str(r.backgroundTaskId))) || (tool === 'Monitor' && (id = str(r.taskId)))) {
      const s = this.session(sessionId);
      if (by) s.owners.set(id, by);
      this.add(s, id, tool === 'Monitor' ? 'watcher' : 'command', { label, command: str(input.command), startedAt });
      this.send(sessionId, s, false);
    } else if (tool === 'Workflow' && r.status === 'async_launched' && (id = str(r.taskId))) {
      const s = this.session(sessionId);
      const toolUseId = str(payload.tool_use_id);
      this.add(s, id, 'workflow', { label, startedAt, ...(toolUseId ? { toolUseId } : {}) });
      this.send(sessionId, s, false);
    } else if (tool === 'TaskStop' && (id = str(r.task_id))) {
      const s = this.sessions.get(sessionId);
      if (s?.names.has(id)) s.stoppedAt.set(id, this.now()); // its last tool hook may still be on its way
      if (s?.items.delete(id)) this.send(sessionId, s, false);
    }
  }

  /** Claude Code's full list. `stopping` is the helper whose own stop carried it (still listed as running, but it is not). */
  private readList(sessionId: string, raw: unknown, stopping: string | undefined): void {
    if (stopping) this.sessions.get(sessionId)?.stoppedAt.set(stopping, this.now());
    if (!Array.isArray(raw)) {
      // An older Claude Code: with no list to correct a missed end, a helper could read "working" forever. Its cards decide.
      const s = this.session(sessionId);
      s.noList = true;
      this.disarm(s); // an armed timer would still say "everything is over"
      s.items.clear();
      this.send(sessionId, s, false);
      return;
    }
    const s = this.session(sessionId);
    s.listedAt = this.now();
    s.noList = false;
    const before = new Map(s.items);
    const next: SessionWork['items'] = new Map();
    let readable = true;
    for (const t of raw.map(obj)) {
      const id = str(t.id);
      if (!id || OVER.test(String(t.status))) continue;
      const prev = before.get(id);
      const kind = KIND[String(t.type)] ?? prev?.kind; // a renamed kind is still the work we saw launched
      if (!kind) { if (!UNSHOWN.test(String(t.type))) readable = false; continue; }
      const label = str(t.description) ?? str(t.name) ?? prev?.label;
      const agentType = str(t.agent_type) ?? prev?.agentType;
      if (kind === 'agent') s.names.set(id, { label, agentType });
      const owner = s.owners.get(id);
      const item = {
        id, kind, seenAt: prev?.seenAt ?? this.now(),
        ...(label ? { label } : {}), ...(agentType ? { agentType } : {}),
        ...((str(t.command) ?? prev?.command) ? { command: str(t.command) ?? prev?.command } : {}),
        ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}), ...(owner ? { ownerAgentId: owner } : {}),
        ...(prev?.toolUseId ? { toolUseId: prev.toolUseId } : {}),
      };
      if (id === stopping) before.set(id, item); else next.set(id, item);
    }
    for (const [id, item] of before) {
      if (!next.has(id) && id !== stopping && !item.waiting && this.now() - item.seenAt < FRESH_MS) next.set(id, item);
    }
    // A helper that is not listed but started something that still runs is waiting on it. Repeated because a helper can
    // wait on a helper that is itself waiting.
    for (let grew = true; grew;) {
      grew = false;
      for (const [id, item] of before) {
        if (item.kind !== 'agent' || next.has(id)) continue;
        if (![...next.keys()].some((other) => s.owners.get(other) === id)) continue;
        next.set(id, { ...item, waiting: true });
        grew = true;
      }
    }
    s.items = next;
    this.send(sessionId, s, false);
    if (readable) this.arm(sessionId, s); else this.disarm(s);
  }

  private arm(sessionId: string, s: SessionWork): void {
    this.disarm(s);
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    s.timer = set(() => { s.timer = undefined; this.send(sessionId, s, true); }, SETTLE_MS);
  }

  private disarm(s: SessionWork): void {
    if (s.timer !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(s.timer);
    s.timer = undefined;
  }

  /** Publish when the list changed. A settled reading always goes out: it is what ends a card whose notice never came. */
  private send(sessionId: string, s: SessionWork, settled: boolean): void {
    const items = [...s.items.values()].map(({ seenAt: _seenAt, ...item }) => item);
    const key = JSON.stringify(items);
    if (!settled && key === s.lastSent) return;
    s.lastSent = key;
    this.deps.publish(sessionId, { items, settled, ...(settled && s.listedAt ? { asOf: s.listedAt } : {}) });
  }
}
