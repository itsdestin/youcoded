import { formatAgyError } from '../../../../shared/agy-errors';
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
import { agyNotice, agyNoticeNeeded } from './usage';

// Workbench fake: chats: create, reply, hand off, move between windows, tags and permissions.

// Reply fixtures for scripted replies (`?reply=<name>`, defaults to `demo`) —
// eager + `?raw` so the shim can pick a script at sendInput() time without an
// async fetch (matches the theme-manifest loading pattern just above).
// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const REPLY_SCRIPTS = import.meta.glob('../fixtures/replies/*.jsonl', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

function replyScriptName(): string {
  if (typeof location === 'undefined') return 'demo';
  return new URLSearchParams(location.search).get('reply') ?? 'demo';
}

// Channels that exist in preload.ts but are ABSENT from useIpc.ts's typed
// contract, so the compiler cannot check them — these are the `(window as any)`
// call sites spec §1.3 names as the caveat. Verified against preload.ts
// 2026-07-29: session.setFlag/setTag/setNote (preload session block),
// detach.openDetached (preload:959), the whole `tags` namespace (preload:405),
// and on.sessionMetaChanged (preload:472). The contract test is the only guard
// on these four groups; do not delete it.
interface UntypedSessionWrites {
  setFlag: (sessionId: string, flag: string, value: boolean) => Promise<{ ok: boolean }>;
  setTag: (sessionId: string, tagId: string, value: boolean) => Promise<{ ok: boolean }>;
  setNote: (sessionId: string, note: string) => Promise<{ ok: boolean }>;
  getMeta: (sessionId: string) => Promise<{ tags: string[]; note: string; supported: boolean; flags: Record<string, boolean> }>;
  // Welcome back (MOCK_ONLY — see mock-only.ts).
  reopenList: () => Promise<Array<{ id: string; skipPermissions: boolean }>>;
  forgetReopen: (ids: string[]) => Promise<{ ok: boolean }>;
}

/** Upsert one session's meta slice, seeding from a `past` row of the same id so
 *  a first write doesn't drop metadata the fixtures already gave that row. */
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
  // WHY: conversation JSONL is replayed as reducer state, not a live scripted
  // turn (reply-script.pending). This single native review ask needs a mock
  // response so a successful Submit is not falsely reported as expired.
  let visualNativeAskOpen = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('seed') === 'bubbles-questions-native';
  // Site mode / phase-2 play-through: a typed message gets a scripted answer
  // (`?reply=<name>`, fixtures/replies/). Shared by BOTH send channels —
  // `session.sendInput` (Claude/PTY sessions) and `native.send` (native
  // sessions, e.g. the `site` scenario's embed session) — because App picks
  // the channel by `session.provider`, not by anything the reply machinery
  // cares about; duplicating the lookup+play body per channel would just be
  // two copies to keep in sync.
  // A fixture may hold SEVERAL turns (one `turn_complete` each): the Nth
  // message sent in a session plays the Nth turn, wrapping around at the end.
  // The site's row-1 loop is a three-message skit (Claude declines, the model
  // is switched, Grok answers, the user reacts) — replaying one fixed answer
  // to every message could not film it. One-turn fixtures behave as before.
  const replyCursor = new Map<string, number>();
  // `echoUser`: record the typed message in the transcript, as both Claude Code and the native
  // backend do; the app draws the bubble optimistically and only this echo confirms it.
  const startReply = (sessionId: string, text: string, echoUser = false) => {
    const raw = REPLY_SCRIPTS[`../fixtures/replies/${replyScriptName()}.jsonl`];
    if (!raw) { console.warn(`[workbench] no reply script "${replyScriptName()}"`); return; }
    const turns = splitTurns(parseReplyScript(raw));
    if (turns.length === 0) return;
    const n = replyCursor.get(sessionId) ?? 0;
    // Control bytes (\r, ESC) must not advance the cursor — playReply ignores them
    // (same predicate, so the two can't drift). Note `?autoplay=` spends turn 1
    // through this path too: the first message TYPED into an autoplayed window
    // plays turn 2 — intended for the sync row's phone half.
    if (!isControl(text)) replyCursor.set(sessionId, n + 1);
    // `?replySpeed=<k>` plays the reply k times faster — text AND the pauses between lines.
    // WHY (2026-09-11): the landing loops were 25–33 s, mostly spent watching a scripted reply
    // stream (the inbox reply alone is ~18 s); Destin asked for ~15 s clips "without losing real
    // content". Speeding playback keeps every word; editing the fixtures would change the copy.
    // `location` is guarded like latencyFromQuery()'s: the shim also runs under the unit tests, which have none.
    const speed = (typeof location !== 'undefined' && Number(new URLSearchParams(location.search).get('replySpeed'))) || 1;
    void playReply(sessionId, text, turns[n % turns.length], {
      transcript: (e) => subs.transcript.forEach((f) => f(e)),
      hook: (e) => subs.hook.forEach((f) => f(e)),
      speed,
      echoUser,
    });
  };
  // `?autoplay=<ms>`: play the fixture's first turn into the first seeded session
  // with nothing typed — a message "arriving" (sync row, phone half). The fixture
  // supplies the user bubble via a user_message line.
  if (typeof location !== 'undefined') {
    const ms = Number(new URLSearchParams(location.search).get('autoplay'));
    if (ms > 0) setTimeout(() => { const id = store.getState().sessions[0]?.id; if (id) startReply(id, '(autoplay)'); }, ms);
  }
  // New session id -> the Resume row it was resumed from. App asks for a
  // session's first page of history TWICE: once for every session it knows
  // (App.tsx `for (const s of sessions) loadFirstPage(s.id)`, no locator) and
  // once from the resume path with the row's id — and only the FIRST ask per
  // session id runs. So the locator-less ask must already know the row.
  const resumedFrom = new Map<string, string>();
  // Explicit handoff (?lease=held:<device>): the real pending tab, notices and
  // draft rules run against this. The first wait ends "may have newer
  // messages"; Try again, Continue or a forced takeover then opens the session.
  // No ownership or freshness is proven here — the backend owns that.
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
    list: async () => store.getState().sessions,
    // The fill (one-core R5-2). The workbench window already holds the conversations it seeded (seed-chat.ts), so a session with no
    // history of its own is answered "you have everything" (a page-less answer starts nothing over); a RESUMED session's saved history
    // (the briefing, a handoff row) comes back as a page, exactly as the old first-page request answered it.
    open: async (req: { sessionId: string; claudeSessionId?: string }) => {
      const page = await detach.requestTranscriptPage!({ sessionId: req.sessionId, claudeSessionId: req.claudeSessionId } as any);
      const facts = { working: false, attention: 'ok' };
      if (page.events.length === 0) return { ok: true as const, epoch: 'workbench', headSeq: 0, resume: 'events' as const, before: [], page: null, after: [], facts };
      return { ok: true as const, epoch: 'workbench', headSeq: 0, resume: 'page' as const, before: [], page, after: [], facts };
    },
    play: () => {},
    onRefill: () => () => {},
    browse: async () => store.getState().past,
    // Welcome back — MOCK_ONLY until the per-install list lands in main.
    reopenList: async () => delay(store.getState().reopen.map((id) => ({ id, skipPermissions: false }))),
    forgetReopen: async (ids: string[]) => {
      store.setState((s) => ({ ...s, reopen: s.reopen.filter((id) => !ids.includes(id)) }));
      return delay({ ok: true });
    },

    create: async (opts) => {
      // `?agyNotice=needed`: refused until the first-use notice is accepted, as main does (agy/manager.ts requireNotice).
      if (opts.provider === 'antigravity' && agyNoticeNeeded()) {
        if (!opts.agyNoticeAccepted) throw new Error(formatAgyError('notice-required', 'The notice about Antigravity chats has not been accepted on this computer.', 'plugin'));
        agyNotice.done = true;
      }
      // Admission belongs to creation, just like the desktop backend. A race
      // fixture must deny BEFORE it emits a session-created event or adds a row.
      if (opts.resumeSessionId && leaseHolder && !lease.released) return { status: 'lease-denied', device: leaseHolder };
      // The same refusals main sends, so `?antigravity=signed-out|not-installed` also shows a start that fails.
      if (opts.provider === 'antigravity' && agyAccount.status.state === 'signed-out') throw new Error(formatAgyError('auth-required', 'Antigravity says you need to sign in.'));
      if (opts.provider === 'antigravity' && agyAccount.status.state === 'not-installed') throw new Error(formatAgyError('not-installed', 'Antigravity (agy) is not installed on this computer.'));
      // Deterministic-ish id without Date.now(): the store's length is enough
      // to keep ids unique within a page, and stable across reloads.
      const id = `wb-new-${store.getState().sessions.length + 1}`;
      // A RESUME (App.tsx handleResumeSession passes resumeSessionId) is
      // created under the placeholder title "Resuming..." and renamed by main
      // once Claude Code's first hook reports in. There is no main here, so the
      // pill stayed "Resuming..." and the chat sat behind "Initializing
      // session..." for good. Take the title from the Resume row itself, and
      // send the first hook event App is waiting for (below) — the promo's
      // phone beat takes a session over and has to land in its conversation.
      // Inline conversation cards use the separate UUID-backed fixture index,
      // not wb-past-* ids. They must emit initialization too, or testing a real
      // resume route here strands the screen behind a fake startup failure.
      const ref = opts.resumeSessionId ? resolveFixture(opts.resumeSessionId) : undefined;
      const resumedRow = store.getState().past.find((p) => p.sessionId === opts.resumeSessionId)
        ?? (ref?.status === 'ok' ? { sessionId: ref.id, name: ref.title } : undefined);
      // Mirrors main's session:create: a conversation already open in a tab
      // answers with that tab (`reused`, resume admission) instead of a second copy,
      // and asks the window to select it, as main's focus request does.
      if (resumedRow) {
        const openId = [...resumedFrom].find(([sid, row]) => row === resumedRow.sessionId
          && store.getState().sessions.some((x) => x.id === sid))?.[0];
        const open = openId ? store.getState().sessions.find((x) => x.id === openId) : undefined;
        if (open) {
          // Main also asks the owning window to select it (session:focus-request).
          queueMicrotask(() => focusSessionSubs.forEach((cb) => cb(open.id)));
          return { ...open, reused: true } as any;
        }
      }
      if (resumedRow) resumedFrom.set(id, resumedRow.sessionId);
      const created = {
        id,
        name: resumedRow?.name || opts.name || 'new session',
        // "No folder": main swaps the sentinel for <userData>/No folder; the
        // workbench shows the same shape of path so headers read "No folder".
        cwd: isNoFolderCwd(opts.cwd) ? '/home/destin/.config/YouCoded/No folder' : (opts.cwd || ''),
        permissionMode: opts.skipPermissions ? 'bypass' : 'normal',
        skipPermissions: !!opts.skipPermissions,
        status: 'active',
        createdAt: FIXTURE_BASE,
        provider: opts.provider ?? 'claude',
        harnessId: (opts as any).harnessId,
        model: opts.model,
        ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      };
      store.setState((s) => ({ ...s, sessions: [...s.sessions, created as any] }));
      // WHY emit: the renderer does not poll. App re-fetches on
      // `on.sessionCreated`; without this the row lands in the store and never
      // on screen, which reads as a bug in the surface under design rather
      // than a hole in the mock. Spec §3.3.
      subs.created.forEach((f) => f(created));
      // "First hook event for a session = Claude is initialized" (App.tsx
      // hookHandler). SessionStart maps to no chat action, so the only effect
      // is lifting the Initializing overlay. Deferred so App has run its
      // sessionCreated handler (SESSION_INIT) before the hook arrives.
      // Every Claude Code session, not only a resumed one (2026-09-26): a brand-new one
      // otherwise sat on "Initializing session…" forever, so no journey could send its
      // first message — the real app lifts it within seconds.
      if (created.provider === 'claude') {
        setTimeout(() => subs.hook.forEach((f) => f({ type: 'SessionStart', sessionId: id, payload: {} })), 50);
      }
      return created;
    },

    // Typed `Promise<boolean>` in useIpc.ts — NOT the {ok} shape the other
    // writes use. A caller treating `false` as success is exactly the bug the
    // type is there to prevent, so it does not go through write().
    destroy: async (sessionId: string) => {
      if (store.refuseWrites) return false;
      store.setState((s) => ({ ...s, sessions: s.sessions.filter((x) => x.id !== sessionId) }));
      // WHY (2026-09-29 one-core R2): the contract's sessionDestroyed callback takes (id, exitCode, focus?);
      // 0 is what App.tsx defaults a missing exitCode to, so listeners see exactly what they did before.
      subs.destroyed.forEach((f) => f(sessionId, 0));
      return true;
    },

    // Claude/PTY sessions only (native sessions use `native.send` below).
    // Control bytes are ignored inside playReply so the PTY-shaped calls App
    // makes for Claude Code sessions ('\r', '\x1b') never start a script.
    canSend: () => true,
    sendInput: (sessionId: string, text: string) => startReply(sessionId, text, true),
    // Your titles for Claude Code's session codes (main/peer-sessions.ts), for the sample messages between sessions.
    peerTitles: async () => ({ 'youcoded-dev-eb': 'Mesh build', 'youcoded-dev-6d': 'Store pages', 'youcoded-dev-41': 'Release notes' }),
    // Workbench has no Claude process: exercise the existing scripted fallback, never pretend a real mod is ready.
    // `?autoFit=busy`: the Claude Code size change is refused because a reply is being written.
    control: async (_sessionId, request) => (request.kind === 'command' && request.command === 'autocompact'
      ? (new URLSearchParams(location.search).get('autoFit') === 'busy' ? { status: 'rejected' as const, message: 'turn-in-flight' } : { status: 'accepted' as const, requestId: 'wb' })
      : { status: 'unavailable' as const }),
    queue: { action: async () => ({ status: 'unavailable' as const }) },
    // No main process here: the screen verdict has no automated writer to gate.
    // Real signature is Promise<boolean> (useIpc.ts/preload.ts), not {ok} —
    // resolvePermission already returns a boolean (false = stale/unknown id).
    respondToPermission: async (requestId: string, decision: any) => {
      if (requestId !== 'native-d4-visual' || !visualNativeAskOpen) return resolvePermission(requestId);
      const behavior = decision?.decision?.behavior;
      const ordered = decision?.decision?.updatedInput?.orderedAnswers;
      // Never claim delivery for malformed/non-answer submissions. This is a
      // dev fixture only; the production broker still validates real request IDs.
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
      // This canned answer has no model continuation; settle its fixture turn
      // rather than leaving a never-ending Thinking chip after the real result.
      subs.transcript.forEach(f => f({ type: 'turn-complete', sessionId: 'wb-2',
        uuid: 'wb-d4-native-end', timestamp: Date.now(),
        // WHY no `model: null` (M5): the typed payload is `model?: string`; absent reads as null downstream.
        data: { stopReason: dismissed ? 'question_dismissed' : 'end_turn' } }));
      return true;
    },

    // Reads the live-session meta slice, falling back to a `past` row of the
    // same id, then to empty. `supported: true` always — the desktop refuses
    // nothing here since Task 5, and a workbench that answered false would
    // render every tag control disabled and hide the surfaces being designed.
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
  // M5 2a. Real backend since (permissions:* on preload + remote-shim); the fake
  // stays so the workbench has rules to show. Removal matches on
  // (tool, pattern, action) because remember() dedupes exact repeats, so that
  // triple is unique within a project; no rule id is needed.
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
  // `openDetached` is real (preload:959) but missing from useIpc.ts's `detach`
  // block, so it cannot come from Ns<'detach'>. Note the real signature takes an
  // OBJECT, not a positional sessionId.
  // The workbench is always a single window, so it IS the leader — but
  // nothing said so before Task 7c: `window.getId` and `detach.getDirectory`
  // both fell through to the catch-all, which resolves everything to `[]`.
  // App.tsx's `isLeader = myWindowId != null && leaderWindowId === myWindowId`
  // then compared `[] === -1` (the catch-all id vs. the useState default) —
  // never equal, so `isLeader` stayed false forever and `usePresence` never
  // called `presenceConnect()`. That is the ACTUAL reason Connect Four sat on
  // "Connecting…": not the game socket (party-client.ts), the leader check
  // gating whether presence even tries to connect. One fixed id for both
  // sides of the comparison is enough — there is only ever one workbench tab.
  const WORKBENCH_WINDOW_ID = 1;
  // `window` is Electron-only plumbing absent from useIpc.ts entirely (like
  // `theme` below) — no Ns<'window'> to type against, so this stays a plain
  // object.
  const windowNs = {
    getId: async () => WORKBENCH_WINDOW_ID,
    // Welcome back's in-app quit warning — MOCK_ONLY. `?quit=ask` plays the
    // close button being pressed, so the prompt is reviewable without a window
    // manager; the answer is only logged. requestId is a fixed string: the
    // workbench is a single tab with no whole-app quit to race this prompt
    // against, so nothing here needs it to be unique.
    onCloseRequest: (cb: (req: { requestId: string; sessions: number; reason?: 'update' }) => void) => {
      // Restart to update (#183) raises the same prompt, so it needs the callback too.
      restartAsk.listener = cb;
      if (typeof location === 'undefined' || new URLSearchParams(location.search).get('quit') !== 'ask') return () => {};
      const t = setTimeout(() => cb({ requestId: 'workbench-close', sessions: store.getState().sessions.length }), 400);
      return () => clearTimeout(t);
    },
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) => {
      console.info('[workbench] close answer', answer);
      // Restart to update waits on this answer: closing the prompt cancels the restart.
      if (answer.requestId === 'workbench-update-restart') restartAsk.settle?.(answer.close);
    },
    // Real main.ts pushes this only when a whole-app quit settles a request
    // the renderer was still waiting on (design §4 step 5) — never reachable
    // here, but the subscription must exist so App's effect has something to
    // call.
    onCloseRequestCancelled: (_cb: (payload: { requestId: string }) => void) => () => {},
  };
  const detach: Ns<'detach'> & { openDetached: (payload: { sessionId: string }) => void } = {
    // Present so `detachAvailable` is true and the "Launch in new window"
    // toggle renders (SessionStrip.tsx:191, ResumeBrowser.tsx:242 both test
    // `typeof ... === 'function'`). A browser tab cannot actually detach — say
    // so loudly rather than pretending it worked.
    openDetached: () => {
      console.warn('[workbench] detach is not available in a browser tab');
    },
    // App.tsx calls this on mount specifically to avoid racing the
    // onDirectoryUpdated push — pulling `leaderWindowId: WORKBENCH_WINDOW_ID`
    // here is what makes `isLeader` resolve true.
    // WHY the buddy chat view gets the sessions (buddy rebuild, 2026-10-25): its session switcher lists the
    // directory, so an empty one drew a buddy with nothing to switch to. App's own window never reads its own row.
    getDirectory: async () => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'buddy-chat'
      ? { leaderWindowId: WORKBENCH_WINDOW_ID, windows: [{ window: { id: WORKBENCH_WINDOW_ID, label: 'Window 1', createdAt: 0 }, sessions: store.getState().sessions as any }] }
      : { leaderWindowId: WORKBENCH_WINDOW_ID, windows: [] }),
    // The first page of a RESUMED session's history (App.tsx loadFirstPage).
    // The catch-all's `[]` has no `.events`, so a resume in the workbench used
    // to show an empty conversation. Student mode answers a resume of the
    // "econ midterm brief" row (scenarios.ts studentPast, wb-past-0) with the
    // briefing fixture as finished history — the promo's phone beat takes that
    // session over and has to show the brief. Everything else: an honest
    // empty page.
    requestTranscriptPage: async (req: { sessionId: string; claudeSessionId?: string }) => {
      const empty = { events: [] as TranscriptEvent[], cursor: null, hasMore: false };
      const row = req.claudeSessionId ?? resumedFrom.get(req.sessionId);
      // A handoff opens on the same saved history its pending tab previewed.
      if (row && handoffRows.has(row)) {
        const page = await chatsearch.read({ provider: 'claude', id: row });
        return { events: (page.events ?? []).map((e: any) => ({ ...e, sessionId: req.sessionId })) as TranscriptEvent[], cursor: null, hasMore: false };
      }
      if (!studentSwitch || row !== 'wb-past-0') return empty;
      const raw = REPLY_SCRIPTS['../fixtures/replies/briefing.jsonl'];
      if (!raw) return empty;
      return { ...empty, events: scriptToEvents(req.sessionId, parseReplyScript(raw), "brief me on tomorrow's econ midterm") };
    },
    // Called unconditionally from App.tsx's mount effect. The workbench is one window that never inherits a session, so there is
    // nothing to claim — but the key must exist, because a missing one is a TypeError at mount, not a no-op.
    claimPending: async () => [],
  };
  // No `tags` namespace exists in useIpc.ts at all, so none of this is
  // compiler-checked. preload.ts:405 names the delete channel `delete`, NOT
  // `remove` — the contract test is what caught that.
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
