// What is on the Inbox, worked out from plain facts. Pure: inbox-service.ts gathers the facts.
import type { SessionSummary } from '../../shared/session-summary-types';
import type { InboxClosedAs, InboxItem, InboxKind, InboxProvider, InboxSnapshot, InboxStop, InboxBackground } from '../../shared/inbox-types';
import { describeAsk, describeWait } from '../background-status';
import { ccProjectSlug, nativeStoreSlug } from '../slug-encoding';
import { capsOf } from '../../shared/session-capabilities';

/** The most of any one string in a pushed ask; a whole file can sit in tool_input. */
const PUSH_STRING_MAX = 4_000;

export interface ListAsk { event: unknown; expired: boolean }
/** A wait with no ask behind it (terminal menu, password, Browser, media). */
export interface ListWait { id: string; text: string; at?: number }
export interface ListSession {
  id: string;
  conversationId: string | null;
  name: string;
  cwd: string;
  provider: InboxProvider;
  summary: SessionSummary;
  asks: ListAsk[];
  waits: ListWait[];
  runningTool?: string;
}
/** An ask remembered from before the app (or its chat) closed. */
export interface ListSaved {
  id: string;
  conversationId: string;
  sessionId: string | null;
  name: string;
  cwd: string;
  provider: InboxProvider;
  kind: 'question' | 'permission' | 'plan';
  title: string;
  since: number;
  payload: Record<string, unknown>;
  binding?: { providerId: string; modelId: string };
}
export interface ListInput {
  sessions: ListSession[];
  saved: ListSaved[];
  stops?: InboxStop[];
  /** By conversation id. */
  backgrounds?: Record<string, InboxBackground>;
  /** Item id → when the snooze ends. */
  snoozes: Record<string, number>;
  /** Item id → first sighting: a re-announced ask carries a new event time. */
  seen: ReadonlyMap<string, number>;
  closed: Record<string, InboxClosedAs>;
  now: number;
  /** This item's ask goes out whole. */
  fullItemId?: string;
}

const RANK: Record<InboxKind, number> = { question: 0, permission: 0, plan: 0, elsewhere: 0, stopped: 1, finished: 2, working: 3 };
const DOT: ReadonlySet<InboxKind> = new Set(['question', 'permission', 'plan', 'elsewhere', 'stopped']);

export function capStrings(value: unknown, max: number = PUSH_STRING_MAX): { value: unknown; truncated: boolean } {
  let truncated = false;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      if (v.length <= max) return v;
      truncated = true;
      return `${v.slice(0, max)}…`;
    }
    if (!v || typeof v !== 'object' || depth > 8) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, depth + 1)]));
  };
  return { value: walk(value, 0), truncated };
}

export function payloadOf(event: unknown): Record<string, any> {
  const p = (event as { payload?: unknown } | null)?.payload;
  return p && typeof p === 'object' ? (p as Record<string, any>) : {};
}

export function askKind(payload: Record<string, any>): 'question' | 'permission' | 'plan' {
  if (payload.tool_name === 'AskUserQuestion') return 'question';
  return payload.tool_name === 'ExitPlanMode' ? 'plan' : 'permission';
}

/** A question's card title is the question itself, whole. */
export function askTitle(event: unknown): string {
  const p = payloadOf(event);
  const q = p.tool_name === 'AskUserQuestion' ? p.tool_input?.questions?.[0]?.question : undefined;
  return typeof q === 'string' && q ? q.replace(/\s+/g, ' ').trim().slice(0, 300) : describeAsk(event);
}

export function buildInbox(input: ListInput): InboxSnapshot {
  const items: InboxItem[] = [];
  const add = (item: Omit<InboxItem, 'waitingSince' | 'snoozedUntil'>, at?: number) => {
    const until = input.snoozes[item.id];
    items.push({ ...item, waitingSince: input.seen.get(item.id) ?? at ?? input.now, ...(until > input.now ? { snoozedUntil: until } : {}) });
  };
  const askOf = (id: string, payload: Record<string, unknown>) => {
    if (input.fullItemId === id) return { requestId: id, payload };
    const capped = capStrings(payload);
    return { requestId: id, payload: capped.value as Record<string, unknown>, ...(capped.truncated ? { truncated: true as const } : {}) };
  };

  for (const s of input.sessions) {
    const chat = { sessionId: s.id, conversationId: s.conversationId, name: s.name, cwd: s.cwd, provider: s.provider };
    const background = s.conversationId ? input.backgrounds?.[s.conversationId] : undefined;
    const before = items.length;
    const stop = input.stops?.find((x) => x.sessionId === s.id);
    for (const a of s.asks) {
      const payload = payloadOf(a.event);
      const id = String(payload._requestId ?? '');
      if (!id) continue;
      const title = askTitle(a.event);
      // Claude Code let go of the hook: only its own menu in the chat can take the answer now.
      if (a.expired) add({ ...chat, id, kind: 'elsewhere', title });
      else add({ ...chat, id, kind: askKind(payload), title, ask: askOf(id, payload), ...(background ? { background } : {}) });
    }
    // Claude Code's limit menu is the limit card's to speak for.
    for (const w of stop?.reason === 'limit' ? s.waits.filter((x) => !x.id.startsWith('prompt:')) : s.waits) add({ ...chat, id: w.id, kind: 'elsewhere', title: w.text }, w.at);
    // A stopped chat is its stop card, not also "working" or "finished".
    if (items.length > before || stop) continue;
    const sum = s.summary;
    if (sum.awaitingCount > 0 || sum.attention === 'stalled') {
      add({ ...chat, id: `wait:${s.id}:${sum.alerts ?? 0}`, kind: 'elsewhere', title: describeWait(undefined, sum) });
    } else if (sum.mayNeedYou) {
      // Before "working": the session list shows amber over green too.
      add({ ...chat, id: `maybe:${s.id}:${sum.lastMessageAt ?? 0}`, kind: 'elsewhere', mayNeedYou: true, title: 'Something in its terminal may be waiting for you' });
    } else if (sum.working || sum.holding) {
      add({ ...chat, id: `working:${s.id}`, kind: 'working', title: '', ...(s.runningTool ? { tool: s.runningTool } : {}) }, sum.lastMessageAt);
    } else if (sum.ready) {
      // The reply's time is in the id: a snoozed "finished" never hides the next one.
      add({ ...chat, id: `finished:${s.id}:${sum.lastMessageAt ?? 0}`, kind: 'finished', title: sum.note ?? s.name }, sum.lastMessageAt);
    }
  }

  for (const stop of input.stops ?? []) {
    // A chat with a question open may look quiet; the question is the card.
    if (stop.reason === 'stuck' && items.some((i) => i.sessionId === stop.sessionId)) continue;
    add({ id: stop.id, kind: 'stopped', sessionId: stop.sessionId, conversationId: stop.conversationId, name: stop.name, cwd: stop.cwd, provider: stop.provider, title: stop.reason, stop }, stop.at);
  }

  for (const q of input.saved) {
    add({ id: q.id, kind: q.kind, sessionId: q.sessionId, conversationId: q.conversationId, name: q.name, cwd: q.cwd, provider: q.provider,
      title: q.title, saved: true, ask: askOf(q.id, q.payload), ...(q.binding ? { binding: q.binding } : {}),
      projectSlug: capsOf(q.provider).ownsStore ? nativeStoreSlug(q.cwd) : ccProjectSlug(q.cwd) }, q.since);
  }

  items.sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.waitingSince - b.waitingSince || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // One that carries on by itself is not waiting for anyone.
  return { items, dot: items.some((i) => DOT.has(i.kind) && !i.snoozedUntil && !i.stop?.carry), closed: input.closed };
}
