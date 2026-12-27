import { formatAgyError } from '../../../../shared/agy-errors';
import { setLimitResume } from '../../../state/limit-resume-store';
import { elsewhereChatOf } from '../mesh-chats';
import type { TranscriptEvent } from '../../../../shared/types';
import { resolveFixture } from '../fixtures/chatsearch';
import type { MockState, MockSessionMeta } from '../scenarios';
import { playReply, resolvePermission, parseReplyScript, isControl, splitTurns, scriptToEvents } from '../reply-script';
import { isNoFolderCwd } from '../../../../shared/no-folder';
import { FIXTURE_BASE } from '../fixtures/clock';
import { type Ns, focusSessionSubs, type MockContext } from './context';
import { createAccountMocks } from './accounts';
import { createFileMocks } from './files';
import { delay } from './latency';
import { withCopyChat } from '../mesh-mock';
import { agyNotice, agyNoticeNeeded } from './usage';

// Workbench fake: chats: create, reply, hand off, move between windows, tags and permissions.

// Scripted replies (`?reply=<name>`, default `demo`), eager so sendInput() can pick one synchronously.
// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const REPLY_SCRIPTS = import.meta.glob('../fixtures/replies/*.jsonl', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

function replyScriptName(): string {
  if (typeof location === 'undefined') return 'demo';
  return new URLSearchParams(location.search).get('reply') ?? 'demo';
}
const startWait = (): number => (typeof location !== 'undefined' && Number(new URLSearchParams(location.search).get('startWait'))) || 50;

// Channels in preload.ts but absent from useIpc.ts's contract, so the compiler cannot check them: flag/tag/note,
// openDetached, `tags` and sessionMetaChanged. The contract test is the only guard; do not delete it.
interface UntypedSessionWrites {
  setFlag: (sessionId: string, flag: string, value: boolean) => Promise<{ ok: boolean }>;
  setTag: (sessionId: string, tagId: string, value: boolean) => Promise<{ ok: boolean }>;
  setNote: (sessionId: string, note: string) => Promise<{ ok: boolean }>;
  getMeta: (sessionId: string) => Promise<{ tags: string[]; note: string; supported: boolean; flags: Record<string, boolean> }>;
  terminalPrograms: () => Promise<Array<{ id: string; name: string }>>;
  // Welcome back.
  reopenList: () => Promise<Array<{ id: string; skipPermissions: boolean }>>;
  forgetReopen: (ids: string[]) => Promise<{ ok: boolean }>;
}

/** Seeds from a `past` row of the same id so a first write keeps its metadata. */
function mergeMeta(
  s: MockState,
  sessionId: string,
  patch: (m: MockSessionMeta) => MockSessionMeta,
): Record<string, MockSessionMeta> {
  const row = s.past.find((p) => p.sessionId === sessionId);
  const current: MockSessionMeta = s.meta[sessionId] ?? {
    tags: row?.tags ?? [],
    note: row?.note ?? '',
    flags: (row?.flags ?? {}) as Record<string, boolean>,
  };
  return { ...s.meta, [sessionId]: patch(current) };
}

export function createSessionMocks(ctx: MockContext, accounts: Pick<ReturnType<typeof createAccountMocks>, 'agyAccount'>, files: Pick<ReturnType<typeof createFileMocks>, 'chatsearch'>) {
  const { store, subs, lease, leaseHolder, write, restartAsk, studentSwitch } = ctx;
  const { agyAccount } = accounts;
  const { chatsearch } = files;
  // This one review ask needs a mock response, or Submit reports it expired.
  let made = 0;
  let visualNativeAskOpen = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('seed') === 'bubbles-questions-native';
  // A typed message gets a scripted answer, for both send channels (session.sendInput and native.send).
  // A fixture may hold several turns (one `turn_complete` each); the Nth message plays the Nth, wrapping.
  const replyCursor = new Map<string, number>();
  // `echoUser`: the app's optimistic bubble is confirmed only by the transcript echo.
  const startReply = (sessionId: string, text: string, echoUser = false) => {
    const raw = REPLY_SCRIPTS[`../fixtures/replies/${replyScriptName()}.jsonl`];
    if (!raw) { console.warn(`[workbench] no reply script "${replyScriptName()}"`); return; }
    const turns = splitTurns(parseReplyScript(raw));
    if (turns.length === 0) return;
    const n = replyCursor.get(sessionId) ?? 0;
    // Control bytes must not advance the turn cursor (same predicate as playReply). An `?autoplay=` turn counts.
    if (!isControl(text)) replyCursor.set(sessionId, n + 1);
    // `?replySpeed=<k>` plays text and pauses k times faster, for short clips. `location` guarded for tests.
    const speed = (typeof location !== 'undefined' && Number(new URLSearchParams(location.search).get('replySpeed'))) || 1;
    void playReply(sessionId, text, turns[n % turns.length], {
      transcript: (e) => subs.transcript.forEach((f) => f(e)),
      hook: (e) => subs.hook.forEach((f) => f(e)),
      speed,
      echoUser,
    });
  };
  // `?autoplay=<ms>`: play the first turn into the first session with nothing typed.
  if (typeof location !== 'undefined') {
    const ms = Number(new URLSearchParams(location.search).get('autoplay'));
    if (ms > 0) setTimeout(() => { const id = store.getState().sessions[0]?.id; if (id) startReply(id, '(autoplay)'); }, ms);
  }
  // New session id -> its Resume row. Only the FIRST history ask per session runs, and App's locator-less ask
  // comes first, so it must already know the row.
  const resumedFrom = new Map<string, string>();
  // Handoff (?lease=held:<device>): the first wait ends "may have newer messages"; Try again, Continue or a
  // forced takeover opens it.
  const handoffs = new Map<string, { create?: any; state: any; tries: number }>();
  const handoffRows = new Set<string>();
  const handoffOpen = async (id: string, source: 'confirmed' | 'saved-copy') => {
    const h = handoffs.get(id)!;
    lease.released = true;
    const created = await session.create!(h.create);
    h.state = { id, status: 'admitted', source, session: created };
    return h.state;
  };
  const handoff = {
    begin: async (conversationId: string, _provider: string, create?: any) => {
      handoffRows.add(conversationId);
      const id = `wb-handoff-${handoffs.size + 1}`;
      handoffs.set(id, { create, state: { id, status: 'waiting' }, tries: 0 });
      return { id, status: 'waiting' };
    },
    status: async (id: string) => handoffs.get(id)?.state ?? { id, status: 'failed' },
    wait: async (id: string) => {
      const h = handoffs.get(id);
      if (!h) return { id, status: 'failed' };
      await new Promise((r) => setTimeout(r, 5000));
      if (h.state.status !== 'waiting') return h.state;
      if (h.tries === 0) {
        h.state = { id, status: 'incomplete', cause: 'receipt not confirmed', holder: { deviceId: 'wb-holder', device: leaseHolder ?? 'Laptop' } };
        return h.state;
      }
      return handoffOpen(id, 'confirmed');
    },
    retry: async (id: string) => {
      const h = handoffs.get(id)!;
      h.tries++;
      h.state = { id, status: 'waiting' };
      return h.state;
    },
    savedCopy: async (id: string) => handoffOpen(id, 'saved-copy'),
    force: async (id: string) => handoffOpen(id, 'saved-copy'),
    cancel: async (id: string) => { const h = handoffs.get(id); if (h) h.state = { id, status: 'cancelled' }; return h?.state ?? { id, status: 'cancelled' }; },
  };
  const session: Ns<'session'> & UntypedSessionWrites = {
    handoff: handoff as any,
    list: async () => withCopyChat(store.getState().sessions),
    // The seeded window already has its conversations, so answer "you have everything"; a resumed session's
    // history comes back as a page.
    open: async (req: { sessionId: string; claudeSessionId?: string }) => {
      const page = await detach.requestTranscriptPage!({ sessionId: req.sessionId, claudeSessionId: req.claudeSessionId } as any);
      const facts = { working: false, attention: 'ok' };
      if (page.events.length === 0) return { ok: true as const, epoch: 'workbench', headSeq: 0, resume: 'events' as const, before: [], page: null, after: [], facts };
      return { ok: true as const, epoch: 'workbench', headSeq: 0, resume: 'page' as const, before: [], page, after: [], facts };
    },
    play: () => {},
    onRefill: () => () => {},
    onWatchState: () => () => {},
    browse: async () => store.getState().past,
    // Two installed programs, so the Terminal's "Start with" list has something to offer.
    terminalPrograms: async () => delay([{ id: 'opencode', name: 'OpenCode' }, { id: 'codex', name: 'Codex' }]),
    // The practice app keeps no record of a past chat's mode: the Resume switch shows the default.
    resumeMode: async () => ({ skipPermissions: null }),
    // Welcome back's per-install list.
    reopenList: async () => delay(store.getState().reopen.map((id) => ({ id, skipPermissions: false }))),
    forgetReopen: async (ids: string[]) => {
      store.setState((s) => ({ ...s, reopen: s.reopen.filter((id) => !ids.includes(id)) }));
      return delay({ ok: true });
    },

    create: async (opts) => {
      // `?agyNotice=needed`: refused until accepted, as main does.
      if (opts.provider === 'antigravity' && agyNoticeNeeded()) {
        if (!opts.agyNoticeAccepted) throw new Error(formatAgyError('notice-required', 'The notice about Antigravity chats has not been accepted on this computer.', 'plugin'));
        agyNotice.done = true;
      }
      // A race fixture must deny BEFORE emitting a session-created event.
      if (opts.resumeSessionId && leaseHolder && !lease.released) return { status: 'lease-denied', device: leaseHolder };
      // The same refusals main sends.
      if (opts.provider === 'antigravity' && agyAccount.status.state === 'signed-out') throw new Error(formatAgyError('auth-required', 'Antigravity says you need to sign in.'));
      if (opts.provider === 'antigravity' && agyAccount.status.state === 'not-installed') throw new Error(formatAgyError('not-installed', 'Antigravity (agy) is not installed on this computer.'));
      // `?mesh=chats-project`: main's refusal for a chat another computer has.
      const elsewhere = elsewhereChatOf(opts.resumeSessionId);
      if (elsewhere) throw new Error(`mesh-chat-elsewhere:${elsewhere}`);
      // No Date.now(): ids stay stable across reloads.
      // Never an id already handed out: a closed chat's number stays taken.
      made = Math.max(made, store.getState().sessions.length) + 1;
      const id = `wb-new-${made}`;
      // A resume is created as "Resuming..." and main renames it on the first hook. With no main, take the Resume
      // row's title and send that hook, or the pill and the starting state stick. Ids from the chatsearch
      // index need it too.
      const ref = opts.resumeSessionId ? resolveFixture(opts.resumeSessionId) : undefined;
      const resumedRow = store.getState().past.find((p) => p.sessionId === opts.resumeSessionId)
        ?? (ref?.status === 'ok' ? { sessionId: ref.id, name: ref.title } : undefined);
      // As main's session:create: an already-open conversation answers with that tab (`reused`) and focuses it.
      if (resumedRow) {
        const openId = [...resumedFrom].find(([sid, row]) => row === resumedRow.sessionId
          && store.getState().sessions.some((x) => x.id === sid))?.[0];
        const open = openId ? store.getState().sessions.find((x) => x.id === openId) : undefined;
        if (open) {
          queueMicrotask(() => focusSessionSubs.forEach((cb) => cb(open.id)));
          return { ...open, reused: true } as any;
        }
      }
      if (resumedRow) resumedFrom.set(id, resumedRow.sessionId);
      const created = {
        id,
        name: resumedRow?.name || opts.name || 'new session',
        // "No folder": the same shape of path main swaps in.
        cwd: isNoFolderCwd(opts.cwd) ? '/home/destin/.config/YouCoded/No folder' : (opts.cwd || ''),
        permissionMode: opts.skipPermissions ? 'bypass' : 'normal',
        skipPermissions: !!opts.skipPermissions,
        status: 'active',
        createdAt: FIXTURE_BASE,
        provider: opts.provider ?? 'claude',
        ...(opts.provider === 'shell' ? { shellName: 'fish' } : {}),
        harnessId: (opts as any).harnessId,
        model: opts.model,
        ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
        ...((opts.provider ?? 'claude') === 'claude' ? { awaitingStart: true } : {}), // as main: until the first hook
      };
      store.setState((s) => ({ ...s, sessions: [...s.sessions, created as any] }));
      // The renderer doesn't poll; it re-fetches on `on.sessionCreated`.
      subs.created.forEach((f) => f(created));
      // The first hook event marks the chat started. Deferred so App has run SESSION_INIT first. `?startWait=<ms>` draws a slow start.
      if (created.provider === 'claude') {
        setTimeout(() => {
          store.setState((st) => ({ ...st, sessions: st.sessions.map((x) => (x.id === id ? { ...x, awaitingStart: undefined } : x)) as any }));
          subs.hook.forEach((f) => f({ type: 'SessionStart', sessionId: id, payload: {} }));
        }, startWait());
      }
      return created;
    },

    // Typed `Promise<boolean>`, not {ok}: `false` read as success is the bug, so no write().
    destroy: async (sessionId: string) => {
      if (store.refuseWrites) return false;
      store.setState((s) => ({ ...s, sessions: s.sessions.filter((x) => x.id !== sessionId) }));
      // 0 is what App.tsx defaults a missing exitCode to.
      subs.destroyed.forEach((f) => f(sessionId, 0));
      return true;
    },

    // Claude/PTY sessions only; playReply ignores control bytes ('\r', '\x1b').
    canSend: () => true,
    sendInput: (sessionId: string, text: string) => startReply(sessionId, text, true),
    // "Save as document": the computer's window saves it itself. `?fail=session.exportDocument` draws the failure.
    exportDocument: async () => ({ ok: true as const, saved: true as const, fileName: 'Chat.md' }),
    // Titles for the session codes in the sample cross-session messages (main/peer-sessions.ts).
    // The row's buttons move its own state, as the computer would (main/limit-resume.ts).
    limitResume: async (sessionId: string, action: 'arm' | 'cancel' | 'continue') => {
      const resetsAt = Date.now() + 2 * 3_600_000 + 10 * 60_000;
      setLimitResume(sessionId, action === 'continue' ? null : { phase: action === 'arm' ? 'waiting' : 'offer', resetsAt });
      return { ok: true };
    },
    peerTitles: async () => ({ 'youcoded-dev-eb': 'Mesh build', 'youcoded-dev-6d': 'Store pages', 'youcoded-dev-41': 'Release notes' }),
    // No Claude process: take the scripted fallback. `?autoFit=busy` refuses the size change mid-reply.
    control: async (_sessionId, request) => (request.kind === 'command' && request.command === 'autocompact'
      ? (new URLSearchParams(location.search).get('autoFit') === 'busy' ? { status: 'rejected' as const, message: 'turn-in-flight' } : { status: 'accepted' as const, requestId: 'wb' })
      : { status: 'unavailable' as const }),
    queue: { action: async () => ({ status: 'unavailable' as const }) },
    // Real signature is Promise<boolean>; resolvePermission returns one (false = stale id).
    respondToPermission: async (requestId: string, decision: any) => {
      if (requestId !== 'native-d4-visual' || !visualNativeAskOpen) return resolvePermission(requestId);
      const behavior = decision?.decision?.behavior;
      const ordered = decision?.decision?.updatedInput?.orderedAnswers;
      // Never claim delivery for a malformed submission.
      if (behavior !== 'deny' && (behavior !== 'allow' || !Array.isArray(ordered)
          || ordered.length !== 2 || ordered.some((item: any) => !item || typeof item.answer !== 'string'
            || (item.note !== undefined && typeof item.note !== 'string')))) return false;
      visualNativeAskOpen = false;
      const dismissed = behavior === 'deny';
      const lines = dismissed ? [] : ordered.map((item: { answer: string; note?: string }) =>
        `Q: Which color?\nA: ${item.answer}${item.note ? `\nNote from the user: ${item.note}` : ''}`);
      subs.transcript.forEach(f => f({ type: 'tool-result', sessionId: 'wb-2',
        uuid: 'wb-d4-native-result', timestamp: Date.now(),
        data: { toolUseId: 'd4-native-ask',
          toolResult: dismissed
            ? 'The user closed this question without answering and took over. Stop here and wait for their next message.'
            : `The user answered:\n\n${lines.join('\n\n')}`, isError: dismissed } }));
      // No model continuation: settle the turn or the Thinking chip never ends.
      subs.transcript.forEach(f => f({ type: 'turn-complete', sessionId: 'wb-2',
        uuid: 'wb-d4-native-end', timestamp: Date.now(),
        // No `model: null`: the payload is `model?: string`.
        data: { stopReason: dismissed ? 'question_dismissed' : 'end_turn' } }));
      return true;
    },

    // Live meta, else the `past` row, else empty. `supported: true`, or every tag control renders disabled.
    getMeta: async (sessionId: string) => {
      const st = store.getState();
      const m = st.meta[sessionId];
      if (m) return { tags: m.tags, note: m.note, supported: true, flags: m.flags };
      const row = st.past.find((p) => p.sessionId === sessionId);
      return {
        tags: row?.tags ?? [],
        note: row?.note ?? '',
        supported: true,
        flags: (row?.flags ?? {}) as Record<string, boolean>,
      };
    },

    setFlag: (sessionId, flag, value) => write(() => {
      store.setState((s) => ({
        ...s,
        meta: mergeMeta(s, sessionId, (m) => ({ ...m, flags: { ...m.flags, [flag]: value } })),
        past: s.past.map((p) => (p.sessionId === sessionId
          ? { ...p, flags: { ...(p.flags ?? {}), [flag]: value } }
          : p)),
      }));
      subs.meta.forEach((f) => f(sessionId, { flag, value }));
    }),

    setTag: (sessionId, tagId, value) => write(() => {
      store.setState((s) => ({
        ...s,
        meta: mergeMeta(s, sessionId, (m) => ({
          ...m,
          tags: value ? [...new Set([...m.tags, tagId])] : m.tags.filter((t) => t !== tagId),
        })),
        past: s.past.map((p) => (p.sessionId === sessionId
          ? {
            ...p,
            tags: value
              ? [...new Set([...(p.tags ?? []), tagId])]
              : (p.tags ?? []).filter((t) => t !== tagId),
          }
          : p)),
      }));
      subs.meta.forEach((f) => f(sessionId, { flag: `tag:${tagId}`, value }));
    }),

    setNote: (sessionId, note) => write(() => {
      store.setState((s) => ({
        ...s,
        meta: mergeMeta(s, sessionId, (m) => ({ ...m, note })),
        past: s.past.map((p) => (p.sessionId === sessionId ? { ...p, note } : p)),
      }));
      subs.meta.forEach((f) => f(sessionId, { note }));
    }),
  };
  // Removal matches (tool, pattern, action), unique per project since remember() dedupes.
  const permissions: Ns<'permissions'> = {
    list: async () => store.getState().permissions,
    remove: async (slug, rule) => {
      if (store.refuseWrites) return false;
      let hit = false;
      store.setState((s) => ({
        ...s,
        permissions: s.permissions.map((p) => {
          if (p.slug !== slug) return p;
          const rules = p.rules.filter((r) => {
            const match = r.tool === rule.tool && r.pattern === rule.pattern && r.action === rule.action;
            if (match) hit = true;
            return !match;
          });
          return { ...p, rules };
        }),
      }));
      return hit;
    },
    removeProject: async (slug) => {
      if (store.refuseWrites) return false;
      const hit = store.getState().permissions.some((p) => p.slug === slug);
      store.setState((s) => ({ ...s, permissions: s.permissions.filter((p) => p.slug !== slug) }));
      return hit;
    },
  };
  // `openDetached` is missing from useIpc.ts's `detach` block; it takes an OBJECT.
  // The workbench is one window, so it IS the leader: without matching ids here `isLeader` stays false (the
  // catch-all's `[]`) and presence never connects.
  const WORKBENCH_WINDOW_ID = 1;
  // `window` is absent from useIpc.ts, so this is a plain object.
  const windowNs = {
    getId: async () => WORKBENCH_WINDOW_ID,
    // `?quit=ask` plays the close button being pressed; the answer is only logged.
    onCloseRequest: (cb: (req: { requestId: string; sessions: number; reason?: 'update' | 'restart' }) => void) => {
      // Restart to update raises the same prompt.
      restartAsk.listener = cb;
      if (typeof location === 'undefined' || new URLSearchParams(location.search).get('quit') !== 'ask') return () => {};
      const t = setTimeout(() => cb({ requestId: 'workbench-close', sessions: store.getState().sessions.length }), 400);
      return () => clearTimeout(t);
    },
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) => {
      console.info('[workbench] close answer', answer);
      // Closing the prompt cancels the restart.
      if (answer.requestId === 'workbench-update-restart') restartAsk.settle?.(answer.close);
    },
    // Never fires here; App's effect needs the subscription.
    onCloseRequestCancelled: (_cb: (payload: { requestId: string }) => void) => () => {},
  };
  const detach: Ns<'detach'> & { openDetached: (payload: { sessionId: string }) => void } = {
    // Present so `detachAvailable` is true and "Launch in new window" renders.
    openDetached: () => {
      console.warn('[workbench] detach is not available in a browser tab');
    },
    // App reads this on mount to resolve `isLeader`. The buddy chat view also needs the sessions for its
    // switcher.
    getDirectory: async () => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'buddy-chat'
      ? { leaderWindowId: WORKBENCH_WINDOW_ID, windows: [{ window: { id: WORKBENCH_WINDOW_ID, label: 'Window 1', createdAt: 0 }, sessions: store.getState().sessions as any }] }
      : { leaderWindowId: WORKBENCH_WINDOW_ID, windows: [] }),
    // First page of a resumed session's history; the catch-all's `[]` has no `.events`. Student mode answers
    // the "econ midterm brief" row with the briefing.
    requestTranscriptPage: async (req: { sessionId: string; claudeSessionId?: string }) => {
      const empty = { events: [] as TranscriptEvent[], cursor: null, hasMore: false };
      const row = req.claudeSessionId ?? resumedFrom.get(req.sessionId);
      // A handoff opens on the history its pending tab previewed.
      if (row && handoffRows.has(row)) {
        const page = await chatsearch.read({ provider: 'claude', id: row });
        return { events: (page.events ?? []).map((e: any) => ({ ...e, sessionId: req.sessionId })) as TranscriptEvent[], cursor: null, hasMore: false };
      }
      if (!studentSwitch || row !== 'wb-past-0') return empty;
      const raw = REPLY_SCRIPTS['../fixtures/replies/briefing.jsonl'];
      if (!raw) return empty;
      return { ...empty, events: scriptToEvents(req.sessionId, parseReplyScript(raw), "brief me on tomorrow's econ midterm") };
    },
    // The workbench inherits no session, but the key must exist or mount throws.
    claimPending: async () => [],
  };
  // No `tags` namespace in useIpc.ts; the delete channel is `delete`, not `remove`.
  const tags = {
    list: async () => store.getState().tags,
    create: async (label: string, color: string) => {
      const tag = {
        id: `tag_${label}`,
        label,
        color,
        archived: false,
        createdAt: '2026-07-29T12:00:00.000Z',
      };
      store.setState((s) => ({ ...s, tags: [...s.tags, tag as any] }));
      return tag;
    },
    update: (id: string, patch: object) => write(() => {
      store.setState((s) => ({
        ...s,
        tags: s.tags.map((t) => (t.id === id ? { ...t, ...patch } : t)),
      }));
    }),
    delete: (id: string) => write(() => {
      store.setState((s) => ({ ...s, tags: s.tags.filter((t) => t.id !== id) }));
    }),
  };
  return { startReply, session, permissions, detach, tags, windowNs };
}
