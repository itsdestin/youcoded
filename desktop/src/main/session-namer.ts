// The whole automatic-naming policy, for every session lane. A name the user typed is never
// overwritten. A reply is one 'turn-complete'; the count is on disk (survives restart and resume,
// max wins across devices). Every effect is injected so tests can make it fail.
import type { TranscriptEvent } from '../shared/types';
import type { ModelBinding } from '../shared/provider-types';
import type { NamingPreferences } from './naming-settings';
import {
  NamingRecord, basicNameFrom, isReviewDue, sanitizeAutoName,
} from './conversations/naming-core';
import { isRealSessionName } from '../shared/session-title';
import { withChatGptRequest } from './providers/chatgpt-request-diagnostics';

/** Failed generations per scheduled review, or an offline provider is asked on every reply. */
const MAX_ATTEMPTS = 3;
const FIRST_MESSAGE_CHARS = 500;
const RECENT_MESSAGE_CHARS = 300;
/** Recent user messages sent besides the opening one; small, never a transcript dump. */
const RECENT_MESSAGES = 3;

export interface SessionNamerDeps {
  /** Read fresh on every decision, so a change takes effect at once. */
  settings: () => NamingPreferences;
  /** Null while unknown (a CC session before its first hook): nothing is counted or generated. */
  identify: (sessionId: string) => { provider: string; storeId: string } | null;
  readNaming: (provider: string, storeId: string) => Promise<NamingRecord | null>;
  mutateNaming: (
    provider: string, storeId: string, fn: (cur: NamingRecord) => NamingRecord,
  ) => Promise<NamingRecord>;
  /** The session's own model; null for Claude Code, whose model lives inside the CLI. */
  getBinding: (sessionId: string) => ModelBinding | null;
  generate: (binding: ModelBinding, prompt: string) => Promise<string>;
  /** Ask the in-session model (the CC auto-title hook): best-effort and free. */
  askInSessionModel?: (sessionId: string, storeId: string) => void;
  currentName: (sessionId: string) => string;
  /** A real name already, stored or live. Basic never replaces one: its origin is unknowable
   *  and may be one the user typed elsewhere. */
  hasTitle: (sessionId: string) => Promise<boolean>;
  /** Called only after the ownership record is written. */
  publish: (sessionId: string, name: string, expectedAutoAt: string, opening: boolean) => Promise<void>;
  /** False once the chat has closed: its last lines can still arrive after forget(). */
  isOpen: (sessionId: string) => boolean;
}

interface SessionState {
  firstUserText?: string;
  recent: string[];
  seenTurns: Set<string>;
  inFlight: boolean;
  attempts: number;
  /** Bumped on rename, clear or mode change; results from an older one are discarded. */
  generation: number;
}

export interface SessionNamer {
  noteEvent: (ev: TranscriptEvent) => void;
  /** Drop in-memory state for a session (exit/destroy). */
  forget: (sessionId: string) => void;
  /** Invalidate work in flight for one session — call on rename and clear. */
  invalidate: (sessionId: string) => void;
  /** Invalidate every session — call when the naming preference changes. */
  invalidateAll: () => void;
}

/** The review prompt. Only the user's own messages, truncated, ever go in it: the settings
 *  explainer promises "conversation excerpts". */
export function buildNamingPrompt(input: {
  first: string; recent: string[]; current: string;
}): string {
  const lines: string[] = [
    'Name this conversation in 3-6 words. Reply with the name only: no quotes, no trailing punctuation, no explanation.',
  ];
  if (isRealSessionName(input.current)) {
    // Reviews may keep the current name — say so, or every review renames.
    lines.push(`The current name is "${input.current}". Keep it unless the conversation is now about something else.`);
  }
  lines.push('', `Opening request: ${input.first.slice(0, FIRST_MESSAGE_CHARS)}`);
  const recent = input.recent.slice(-RECENT_MESSAGES).map((t) => t.slice(0, RECENT_MESSAGE_CHARS));
  if (recent.length) {
    lines.push('', 'Most recent requests:', ...recent.map((t) => `- ${t}`));
  }
  return lines.join('\n');
}

// WHY (2026-12-21): a chat's name must never come from a settings change. "/effort high" went through the opening-name step like any first message and became a tab called "High"
// (a chat opened on this device, e.g. after a move, whose first line here was the effort change). Effort, Fast and model switches say nothing about what the chat is about.
const SETTINGS_COMMAND = /^\s*\/(?:effort|fast|model)(?:\s|$)/i;

export function createSessionNamer(deps: SessionNamerDeps): SessionNamer {
  const sessions = new Map<string, SessionState>();

  function stateFor(sessionId: string): SessionState {
    let s = sessions.get(sessionId);
    if (!s) {
      s = { recent: [], seenTurns: new Set(), inFlight: false, attempts: 0, generation: 0 };
      sessions.set(sessionId, s);
    }
    return s;
  }

  /** Set the opening placeholder once, without consuming a completed reply. */
  async function nameOpening(sessionId: string, state: SessionState, text: string): Promise<void> {
    try {
      const generation = state.generation;
      if (deps.settings().mode === 'off') return;
      const ident = deps.identify(sessionId);
      if (!ident) return;
      // WHY: a legacy title has no ownership record. Fail closed on read errors
      // rather than replacing a title that might have been chosen by the user.
      if (await deps.hasTitle(sessionId).catch(() => true)) return;
      if (generation !== state.generation || deps.settings().mode === 'off') return;
      const name = basicNameFrom(text);
      if (!name) return;
      const at = new Date().toISOString();
      let wrote = false;
      await deps.mutateNaming(ident.provider, ident.storeId, (cur) => {
        // WHY: this callback runs under the store lock. The earlier title read
        // cannot arbitrate two namers or a rename while waiting for the lock.
        if (generation !== state.generation || deps.settings().mode === 'off' || cur.manual || cur.auto) return cur;
        wrote = true;
        return { ...cur, auto: name, autoAt: at };
      });
      if (!wrote) return;
      // Off, a rename or a stored title may have landed during the write. Not publishing would
      // leave a ghost title on resume, so roll back, but only our exact write.
      const titlePresent = await deps.hasTitle(sessionId).catch(() => true);
      if (titlePresent || generation !== state.generation || deps.settings().mode === 'off') {
        await deps.mutateNaming(ident.provider, ident.storeId, (cur) => (
          cur.auto === name && cur.autoAt === at && !cur.manual
            // A synced copy may still carry this placeholder. Its clear must
            // win the auto-slot merge even when both writes share a millisecond.
            ? { ...cur, auto: '', autoAt: new Date(Math.max(Date.now(), Date.parse(at) + 1)).toISOString() }
            : cur
        ));
        return;
      }
      await deps.publish(sessionId, name, at, true);
    } catch {
      // Naming is best-effort and must not interrupt a chat turn.
    }
  }

  /** Count one reply, then review if due. The count stays outside the in-flight guard, or
   *  replies landing during a slow review are dropped; only the model call is exclusive. */
  async function review(sessionId: string, state: SessionState): Promise<void> {
    // The finally must release only a flag THIS call set, not a running review's.
    let acquired = false;
    try {
      const prefs = deps.settings();
      // Off never counts or writes, so enabling later names on the next reply.
      if (prefs.mode === 'off') return;

      const ident = deps.identify(sessionId);
      if (!ident) return; // no store identity yet — an honest skip, not a failure

      const existing = await deps.readNaming(ident.provider, ident.storeId).catch(() => null);
      // The user owns this name: never count, ask a model or write.
      if (existing?.manual) return;

      const counted = await deps.mutateNaming(ident.provider, ident.storeId, (cur) => (
        // Re-checked under the lock: a rename that landed between the read
        // above and this write must stop the counter too.
        cur.manual ? cur : { ...cur, replies: cur.replies + 1 }
      ));
      if (counted.manual || !isReviewDue(counted)) return;

      // Two reviews due back to back must not both ask a model.
      if (state.inFlight) return;
      state.inFlight = true;
      acquired = true;
      const generation = state.generation;

      if (prefs.mode === 'basic') {
        // Basic names once from the opening request and keeps any existing name.
        if (counted.auto || await deps.hasTitle(sessionId).catch(() => true)) {
          await markReviewed(ident, counted);
          return;
        }
        const name = basicNameFrom(state.firstUserText ?? '');
        if (!name) return; // no opening message yet; try again next reply
        await commit(sessionId, state, ident, generation, name);
        return;
      }

      // AI. A chosen naming model wins; otherwise the conversation's own model.
      const binding = prefs.model ?? deps.getBinding(sessionId);
      if (!binding) {
        // Claude Code with no chosen naming model: ask in-session. Never substitute a paid provider.
        deps.askInSessionModel?.(sessionId, ident.storeId);
        await markReviewed(ident, counted);
        return;
      }

      const prompt = buildNamingPrompt({
        first: state.firstUserText ?? '',
        recent: state.recent,
        current: deps.currentName(sessionId),
      });
      state.attempts += 1;
      let raw: string;
      try {
        // Own 'title' lane: naming must not overwrite the conversation's diagnostic baseline.
        raw = await withChatGptRequest(sessionId, 'title', () => deps.generate(binding, prompt));
      } catch {
        // Silent: retry next reply until this review's attempts are spent.
        if (state.attempts >= MAX_ATTEMPTS) {
          state.attempts = 0;
          await markReviewed(ident, counted).catch(() => { /* best-effort */ });
        }
        return;
      }
      const name = sanitizeAutoName(raw);
      if (!name) {
        // An empty reply is a failed attempt, not a name — never write a blank.
        if (state.attempts >= MAX_ATTEMPTS) {
          state.attempts = 0;
          await markReviewed(ident, counted).catch(() => { /* best-effort */ });
        }
        return;
      }
      state.attempts = 0;
      await commit(sessionId, state, ident, generation, name);
    } catch {
      // Naming must never take a turn down with it.
    } finally {
      if (acquired) state.inFlight = false;
    }
  }

  /** Advance the schedule cursor without changing the name. */
  async function markReviewed(
    ident: { provider: string; storeId: string }, seen: NamingRecord,
  ): Promise<void> {
    await deps.mutateNaming(ident.provider, ident.storeId, (cur) => (
      { ...cur, reviewed: Math.max(cur.reviewed, seen.replies) }
    ));
  }

  /** Persist then publish. Re-checks here because the user may rename or switch naming off
   *  during the model call. */
  async function commit(
    sessionId: string,
    state: SessionState,
    ident: { provider: string; storeId: string },
    generation: number,
    name: string,
  ): Promise<void> {
    if (generation !== state.generation) return; // superseded by a rename/clear/mode change
    if (deps.settings().mode === 'off') return;
    const written = await deps.mutateNaming(ident.provider, ident.storeId, (cur) => {
      // Under the lock, a rename wins outright.
      if (cur.manual) return cur;
      // A rollback can stamp a tombstone one millisecond ahead of the wall
      // clock. A subsequent AI name must beat that stamp in either merge order.
      const at = new Date(Math.max(Date.now(), Date.parse(cur.autoAt) + 1)).toISOString();
      return { ...cur, auto: name, autoAt: at, reviewed: Math.max(cur.reviewed, cur.replies) };
    });
    if (written.manual) return;
    if (generation !== state.generation) return; // raced again during the write
    await deps.publish(sessionId, name, written.autoAt, false);
  }

  return {
    noteEvent(ev: TranscriptEvent) {
      if (!deps.isOpen(ev.sessionId)) return;
      const state = stateFor(ev.sessionId);

      if (ev.type === 'user-message') {
        const text = String((ev.data as { text?: unknown } | undefined)?.text ?? '');
        if (!text.trim() || SETTINGS_COMMAND.test(text)) return;
        if (state.firstUserText === undefined) {
          state.firstUserText = text;
          void nameOpening(ev.sessionId, state, text);
        }
        state.recent.push(text);
        if (state.recent.length > RECENT_MESSAGES) state.recent.shift();
        return;
      }

      if (ev.type === 'turn-complete') {
        // Duplicate delivery of the SAME turn (takeover/resume hand-off) must
        // not spend a reply of the schedule.
        const uuid = (ev as { uuid?: string }).uuid;
        if (uuid) {
          if (state.seenTurns.has(uuid)) return;
          state.seenTurns.add(uuid);
          // Bounded: only the recent window can plausibly be re-delivered.
          if (state.seenTurns.size > 200) {
            state.seenTurns = new Set([...state.seenTurns].slice(-100));
          }
        }
        // Fire-and-forget: this runs inside a synchronous transcript-event
        // listener and must never block it. review() catches everything.
        void review(ev.sessionId, state);
      }
    },

    forget(sessionId: string) { sessions.delete(sessionId); },

    invalidate(sessionId: string) { stateFor(sessionId).generation += 1; },

    invalidateAll() { for (const s of sessions.values()) s.generation += 1; },
  };
}
