import { ToolCallState } from '../../shared/types';

// Task state derived from the to-do tool calls (TaskCreate/Update/Get/List and TodoWrite), in
// insertion order. Pure: memoize on the Map ref. TaskCreate returns its id only in the response
// text, and TaskList is the authoritative snapshot (both coupled to Claude Code:
// docs/cc-dependencies.md).

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';

interface TaskEvent {
  /** The toolUseId that produced this event — lets the UI scroll-link back. */
  toolUseId: string;
  toolName: string;
  status?: TaskStatus;
  /**
   * The tool input (for TaskCreate/TaskUpdate) or a synthesized row subset
   * (for TaskList). Shape varies by toolName. Consumers that need a uniform
   * view should branch on toolName.
   */
  patch?: Record<string, unknown>;
}

export interface TaskState {
  id: string;
  subject?: string;
  description?: string;
  activeForm?: string;           // Present-continuous label shown while in_progress
  priority?: string;
  status?: TaskStatus;
  /** Insertion index in toolCalls where this task first appeared — stable sort key. Always set by buildTasksById. */
  orderIndex: number;
  /** Events in chronological order (insertion order of toolCalls Map). */
  events: TaskEvent[];
  /** User-flagged-inactive in the UI. View-model only; not derived from tool calls. */
  markedInactive?: boolean;
}

/** Parses "Task #1 created successfully: <subject>". If the format changes, tasks appear only
 *  once TaskUpdate/TaskList mention them. */
export function parseTaskCreateResult(text: string): { id: string; subject: string } | null {
  if (typeof text !== 'string') return null;
  const match = text.match(/^Task #(\d+) created successfully: (.+)$/);
  if (!match) return null;
  return { id: match[1], subject: match[2] };
}

/** Parses TaskList rows like "#1 [completed] Task 1: Create worktree" ("Task N: " optional);
 *  malformed lines are skipped. */
export function parseTaskListResult(text: string): Array<{ id: string; status: TaskStatus; subject: string }> {
  if (typeof text !== 'string' || text.length === 0) return [];
  const rows: Array<{ id: string; status: TaskStatus; subject: string }> = [];
  // 'deleted' is intentionally omitted — CC's TaskList never emits that status
  // in sampled transcripts. TaskStatus includes 'deleted' for TaskUpdate paths.
  const lineRegex = /^#(\d+) \[(pending|in_progress|completed)\] (?:Task \d+: )?(.+)$/;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(lineRegex);
    if (!match) continue;
    rows.push({ id: match[1], status: match[2] as TaskStatus, subject: match[3].trim() });
  }
  return rows;
}

// TaskStop is not a to-do tool: listed here it creates a nameless task stuck pending.
const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList']);

/** Prefix for tasks that came from a TodoWrite list, so the next list can replace only those. */
const TODO_ID_PREFIX = 'todo:';

interface TodoItem { content: string; status: TaskStatus; activeForm?: string }

/** The usable items of a TodoWrite input. Malformed items are skipped, never thrown on. */
function readTodoItems(input: Record<string, unknown>): TodoItem[] {
  const raw = input.todos;
  if (!Array.isArray(raw)) return [];
  const out: TodoItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { content, status, activeForm } = item as Record<string, unknown>;
    if (typeof content !== 'string' || content.trim() === '') continue;
    const st = status === 'in_progress' || status === 'completed' ? status : 'pending';
    out.push({ content, status: st, ...(typeof activeForm === 'string' && { activeForm }) });
  }
  return out;
}

/** A TodoWrite REPLACES the list. Ids come from the item's words, not position, so the "Marked
 *  inactive" flag stays with its task when a step is inserted; repeats get "#2". */
function applyTodoWrite(tasks: Map<string, TaskState>, tool: ToolCallState, i: number): void {
  const items = readTodoItems(tool.input || {});
  const seen = new Map<string, number>();
  const kept = new Set<string>();
  items.forEach((item, pos) => {
    const n = (seen.get(item.content) ?? 0) + 1;
    seen.set(item.content, n);
    const id = `${TODO_ID_PREFIX}${item.content}${n > 1 ? `#${n}` : ''}`;
    kept.add(id);
    const existing = tasks.get(id);
    tasks.set(id, {
      id,
      subject: item.content,
      activeForm: item.activeForm ?? existing?.activeForm,
      status: item.status,
      // Fractions keep this write's items between this call's index and the next.
      orderIndex: i + pos / (items.length + 1),
      events: [...(existing?.events ?? []), {
        toolUseId: tool.toolUseId,
        toolName: tool.toolName,
        status: item.status,
        patch: { ...item },
      }],
    });
  });
  for (const id of [...tasks.keys()]) {
    if (id.startsWith(TODO_ID_PREFIX) && !kept.has(id)) tasks.delete(id);
  }
}

/** Tool calls before the last "Conversation cleared" divider: /clear drops the model's to-do
 *  list while the cards stay visible. Compaction keeps the list. */
export function toolIdsBeforeLastClear(session: {
  timeline: ReadonlyArray<{ kind: string; turnId?: string; marker?: { variant?: string } }>;
  assistantTurns: ReadonlyMap<string, { segments: ReadonlyArray<{ type: string; groupId?: string }> }>;
  toolGroups: ReadonlyMap<string, { toolIds: string[] }>;
}): Set<string> {
  const out = new Set<string>();
  let last = -1;
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const e = session.timeline[i];
    if (e.kind === 'system-marker' && e.marker?.variant === 'clear') { last = i; break; }
  }
  for (let i = 0; i < last; i++) {
    const e = session.timeline[i];
    if (e.kind !== 'assistant-turn' || !e.turnId) continue;
    for (const seg of session.assistantTurns.get(e.turnId)?.segments ?? []) {
      if (seg.type !== 'tool-group' || !seg.groupId) continue;
      for (const id of session.toolGroups.get(seg.groupId)?.toolIds ?? []) out.add(id);
    }
  }
  return out;
}

/** `beforeClear`: tool calls from before the last clear (toolIdsBeforeLastClear) — ignored. */
export function buildTasksById(toolCalls: Map<string, ToolCallState>, beforeClear?: ReadonlySet<string>): Map<string, TaskState> {
  const tasks = new Map<string, TaskState>();

  // Scan in insertion order. `idx` gives us stable orderIndex values.
  let idx = 0;
  for (const tool of toolCalls.values()) {
    const i = idx++;
    const isTodoWrite = tool.toolName === 'TodoWrite';
    if (!isTodoWrite && !TASK_TOOLS.has(tool.toolName)) continue;
    if (beforeClear?.has(tool.toolUseId)) continue; // /clear ended that context
    // A rejected call changed nothing.
    if (tool.status === 'failed') continue;
    if (isTodoWrite) { applyTodoWrite(tasks, tool, i); continue; }
    const input = tool.input || {};

    // --- TaskList: authoritative snapshot, overwrites current tasks ---
    if (tool.toolName === 'TaskList' && typeof tool.response === 'string') {
      for (const row of parseTaskListResult(tool.response)) {
        const existing = tasks.get(row.id) || { id: row.id, events: [], orderIndex: i };
        tasks.set(row.id, {
          ...existing,
          subject: row.subject ?? existing.subject,
          status: row.status,
          events: [...existing.events, {
            toolUseId: tool.toolUseId,
            toolName: tool.toolName,
            status: row.status,
            patch: { taskId: row.id, subject: row.subject, status: row.status },
          }],
        });
      }
      continue;
    }

    // --- TaskCreate: derive id from the response string if the input lacks it ---
    let taskId = input.taskId as string | undefined;
    if (!taskId && tool.toolName === 'TaskCreate' && typeof tool.response === 'string') {
      const parsed = parseTaskCreateResult(tool.response);
      if (parsed) taskId = parsed.id;
    }
    if (!taskId) continue;
    // TaskGet only reads: it must not invent a task.
    if (tool.toolName === 'TaskGet' && !tasks.has(taskId)) continue;

    const existing = tasks.get(taskId) || { id: taskId, events: [], orderIndex: i };
    const status = input.status as TaskStatus | undefined;

    const event: TaskEvent = {
      toolUseId: tool.toolUseId,
      toolName: tool.toolName,
      ...(status && { status }),
      patch: { ...input },
    };

    tasks.set(taskId, {
      ...existing,
      // Last writer wins.
      subject: (input.subject as string | undefined) ?? existing.subject,
      description: (input.description as string | undefined) ?? existing.description,
      activeForm: (input.activeForm as string | undefined) ?? existing.activeForm,
      priority: (input.priority as string | undefined) ?? existing.priority,
      status: status ?? existing.status,
      events: [...existing.events, event],
    });
  }

  // A deleted task leaves the list, or it reads as completed work.
  for (const [id, t] of tasks) if (t.status === 'deleted') tasks.delete(id);

  return tasks;
}

// Cached per published toolCalls Map (the reducer copies, never edits), so N readers scan once.
// buildTasksById stays uncached: tests mutate and rebuild one Map.
const sharedTasks = new WeakMap<
  Map<string, ToolCallState>,
  { none?: Map<string, TaskState>; byClear: WeakMap<ReadonlySet<string>, Map<string, TaskState>> }
>();
export function buildTasksByIdShared(toolCalls: Map<string, ToolCallState>, beforeClear?: ReadonlySet<string>): Map<string, TaskState> {
  let entry = sharedTasks.get(toolCalls);
  if (!entry) { entry = { byClear: new WeakMap() }; sharedTasks.set(toolCalls, entry); }
  if (!beforeClear) return (entry.none ??= buildTasksById(toolCalls));
  let hit = entry.byClear.get(beforeClear);
  if (!hit) { hit = buildTasksById(toolCalls, beforeClear); entry.byClear.set(beforeClear, hit); }
  return hit;
}

const isTaskCall = (tool: ToolCallState) => tool.toolName === 'TodoWrite' || TASK_TOOLS.has(tool.toolName);

/** Do two versions of a chat's tool calls hold the same task calls, in the same order? Task lists are built from
 *  those alone, so a reader can keep the older map and skip a redraw. */
export function sameTaskCalls(a: Map<string, ToolCallState>, b: Map<string, ToolCallState>): boolean {
  const nextTask = (calls: Iterator<ToolCallState>) => {
    for (let r = calls.next(); !r.done; r = calls.next()) if (isTaskCall(r.value)) return r.value;
    return undefined;
  };
  const left = a.values();
  const right = b.values();
  for (;;) {
    const x = nextTask(left);
    if (x !== nextTask(right)) return false;
    if (!x) return true;
  }
}

export const TASK_LIFECYCLE: TaskStatus[] = ['pending', 'in_progress', 'completed'];
