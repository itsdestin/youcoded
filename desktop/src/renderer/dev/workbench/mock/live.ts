import type { NativePermissionMode } from '../../../../shared/permission-types';
import { nativeStartupBlocked, type NativeStartupState } from '../../../../shared/native-startup';
import type { SessionLive } from '../../../../shared/session-live-types';
import type { TranscriptEvent, DelegatedModelsView } from '../../../../shared/types';
import { RUNS } from '../specialist-runs';
import { buildHydratePayload } from '../seed-chat';
import { specialistRoster, delegatedModels as seedDelegatedModels } from '../fixtures/specialists';
import type { Ns, MockContext } from './context';
import { createSyncMocks } from './sync';
import { createSessionMocks } from './sessions';
import { getLatency, delay } from './latency';
import { updateStatusSwitch, announcementSwitch } from './switches';
import { chatgptUsageFixture, agyUsagePin, agyUsageFixture, agyNoticeNeeded, statusBarFixtureFor } from './usage';

// Workbench fake: what an open chat pushes: native, specialists, modes and `on.*`.

/** File text for the session-context panel's on-demand read. Small on purpose:
 *  enough to render the markdown, the got/cut comparison and the line counts,
 *  without carrying a real CLAUDE.md around in the bundle. One of each is
 *  deliberately SHORTENED — the comparison is most of what the panel is for, and
 *  a workbench that only ever shows whole files never renders it. */
const CONTEXT_TEXT: {
  user: { path: string; text: string; full: string; truncated: boolean };
  project: { path: string; text: string; full: string; truncated: boolean };
  skills: Record<string, { path: string; text: string; full: string; truncated: boolean }>;
} = (() => {
  const projectFull = [
    '# CLAUDE.md', '',
    '## Theme authoring', '- Tokens are named --bg-*, --fg-*, --border-*',
    '- Every theme ships a dark variant', '',
    '## Marketplace', '- Publish through /theme-builder', '- Bump the version on every change', '',
    '## Building', '- npm run build', '- npm test before opening a pull request', '',
    '## Review', '- Screenshots for anything that changes on screen',
  ].join('\n');
  const projectCut = [
    '# CLAUDE.md', '',
    '## Theme authoring', '- Tokens are named --bg-*, --fg-*, --border-*',
    '- Every theme ships a dark variant', '',
    '## Marketplace', '\u2026', '',
    '## Building', '\u2026', '',
    '## Review', '\u2026', '',
    "[3 of 4 sections above are shown as heading + first line(s), marked \u2026, to fit this model's context window. Every heading is present \u2014 Read CLAUDE.md for the full text of any section you need.]",
  ].join('\n');
  const skillFull = [
    '# theme-builder', '',
    'Build, preview and publish a community theme.', '',
    '## Steps', '1. Pick a base theme to start from.', '2. Change the tokens you care about.',
    '3. Preview it against a busy conversation.', '4. Publish it to the marketplace.', '',
    '## Rules', '- Never ship a theme without a dark variant.', '- Contrast is checked in CI and will fail you.',
  ].join('\n');
  const whole = (path: string, text: string) => ({ path, text, full: text, truncated: false });
  return {
    // Your own rules, read whole — nothing shortens this one, which is the point
    // of having an untrimmed fixture beside the trimmed project file.
    user: whole('/home/destin/.claude/CLAUDE.md', [
      '# My rules', '',
      '## How to talk to me', '- Plain words, no jargon.', '- Say what I will see change.', '',
      '## Always', '- Ask before deleting anything.',
    ].join('\n')),
    project: { path: '/home/destin/youcoded-dev/wecoded-themes/CLAUDE.md', text: projectCut, full: projectFull, truncated: true },
    skills: {
      'wecoded-themes-plugin:theme-builder': {
        path: '/home/destin/.claude/skills/theme-builder/SKILL.md',
        text: `${skillFull.slice(0, 150)}\n\n[...truncated to fit this model's context window. Read /home/destin/.claude/skills/theme-builder/SKILL.md for the rest.]`,
        full: skillFull,
        truncated: true,
      },
      'wecoded-marketplace-publisher:marketplace-publisher': whole(
        '/home/destin/.claude/skills/marketplace-publisher/SKILL.md',
        '# marketplace-publisher\n\nPublish a skill to the marketplace.\n\n- Check the manifest first.\n- Bump the version.',
      ),
      'youcoded-chatsearch:chatsearch': whole(
        '/home/destin/.claude/skills/chatsearch/SKILL.md',
        '# chatsearch\n\nSearch your past conversations.\n\nStart with find, then show one.',
      ),
      // A skill kept in the project's own folder (#251), so the Project tab has one to open.
      'release-notes': whole(
        '/home/destin/youcoded-dev/wecoded-themes/.claude/skills/release-notes/SKILL.md',
        '# release-notes\n\nWrite this project’s release notes from its merged changes.\n\n- One line per change, in plain words.\n- Newest first.',
      ),
    },
  };
})();

export function createLiveMocks(ctx: MockContext, sessions: Pick<ReturnType<typeof createSessionMocks>, 'startReply'>, sync: Pick<ReturnType<typeof createSyncMocks>, 'onRemoteConversationStatus'>) {
  const { store, write, subs, unseen, activeScenario } = ctx;
  const { startReply } = sessions;
  const { onRemoteConversationStatus } = sync;
  // WHY opt-in and wb-2 only: existing practice chats keep their historical default.
  // Replay and live choices use the real shared fact, never a composer/draft mutation.
  const startupPhase = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('nativeStartup');
  const startupBase = { hostId: 'workbench', generation: 1, revision: 1 };
  let startup: NativeStartupState | undefined =
    startupPhase === 'opening' ? { ...startupBase, phase: 'opening' }
    : startupPhase === 'connecting' ? { ...startupBase, phase: 'connecting', attemptId: 'wb-tools-1' }
    : startupPhase === 'failed' ? { ...startupBase, phase: 'failed', attemptId: 'wb-tools-1', cause: 'tools', canContinue: true,
      issues: [{ id: 'wb-reference', label: 'Reference library', error: 'Connection timed out.' }] }
    : startupPhase === 'ready' ? { ...startupBase, phase: 'ready' } : undefined;
  const startupListeners = new Set<(event: SessionLive) => void>();
  const startupEvent = (): SessionLive => ({ sessionId: 'wb-2', kind: 'native-startup', state: startup! });
  const publishStartup = (state: NativeStartupState) => {
    startup = state;
    startupListeners.forEach(cb => cb(startupEvent()));
  };
  let contextPreferences: import('../../../../shared/context-preferences').ContextPreferences = { openrouter: 'standard', chatgpt: 'standard' };
  let stepGuard: number | null = null;
  const nativeModes = new Map<string, NativePermissionMode>();
  const nativePermission = {
    getPermissionMode: async (sessionId: string) => nativeModes.get(sessionId) ?? 'ask',
    setPermissionMode: async (sessionId: string, mode: NativePermissionMode) => {
      if (store.refuseWrites) return nativeModes.get(sessionId) ?? 'ask';
      nativeModes.set(sessionId, mode);
      return mode;
    },
  };
  let queuedSends = 0;
  const native: Ns<'native'> = {
    supported: true,
    startupAction: async (sessionId, attemptId, action) => {
      if (store.refuseWrites || sessionId !== 'wb-2' || startup?.phase !== 'failed' || startup.attemptId !== attemptId) return { ok: false };
      const failed = startup;
      if (action === 'continue') {
        publishStartup({ ...startupBase, revision: failed.revision + 1, phase: 'ready', skippedTools: failed.issues.map(issue => issue.id) });
      } else {
        const connecting: NativeStartupState = { ...startupBase, revision: failed.revision + 1, phase: 'connecting', attemptId: `${attemptId}-retry` };
        publishStartup(connecting);
        await delay(null);
        // WHY identity check: a superseded retry must never settle a newer attempt.
        if ((startup as NativeStartupState | undefined) === connecting) publishStartup({ ...startupBase, revision: connecting.revision + 1, phase: 'ready' });
      }
      return { ok: true, state: startup };
    },
    getContextPreferences: async () => ({ ...contextPreferences }),
    setContextPreferences: async (patch) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      contextPreferences = { ...contextPreferences, ...patch };
      return { ...contextPreferences };
    },
    // Permission mode per native session. WHY (2026-09-24): with no entry here the
    // catch-all proxy answered `[]`, which App.tsx reads as 'unknown' — so every
    // native session in the workbench wore a red "PERMISSION UNKNOWN" chip no real
    // session shows (seen in the themes' preview screenshots). A new session starts
    // on 'ask', the preset default (main/harness/preset-registry.ts).
    // getPermissionMode is in preload but not in the renderer's Window type (App.tsx
    // reaches it through `as any`), so it is spread in rather than written here.
    ...nativePermission,
    getStepGuard: async () => stepGuard,
    setStepGuard: async (value: number | null) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      stepGuard = value;
      return stepGuard;
    },
    // Native sessions (no PTY) send through THIS channel, not
    // `session.sendInput` — see native-send.ts / pty-input-gate.ts's
    // `canPtySend`, which refuses provider:'native' outright. The `site`
    // scenario's embed session is native, so without this the landing-page
    // demo's composer looked broken (message accepted, nothing ever answers).
    // Shares startReply with session.sendInput — see that helper's WHY.
    send: async (sessionId: string, text: string, _attachments?: string[]) => {
      if (store.refuseWrites) return { status: 'failed', reason: 'not-live' };
      if (sessionId === 'wb-2' && nativeStartupBlocked(startup)) return { status: 'failed', reason: 'initializing' };
      // `?sendRefused=<reason>`: every send is turned down for that reason, so its notice and the message kept in the box can be seen.
      const refused = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sendRefused') : null;
      if (refused) return { status: 'failed', reason: refused as 'card-waiting' };
      // `?queueSends=1`: answer as if the assistant were busy, so typed messages
      // wait in the strip above the message box (Send now / Edit / Cancel).
      // WHY a switch: the strip is renderer-local and a restored chat copy
      // deliberately drops it, so it can only be shown by sending while busy.
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('queueSends') === '1') {
        return { status: 'queued', queueId: `wb-queued-${++queuedSends}` };
      }
      // WHY echoUser + the delay (2026-10-21, #79): the real native backend records the typed message
      // in its transcript, and that echo is what clears the bubble's `pending` flag. But the app draws
      // its bubble only AFTER this send's answer arrives (submit-outgoing.ts sendToNative), and the
      // answer itself is held back by the workbench's `?latency=`. An echo fired right now landed
      // BEFORE the bubble existed, so it was drawn as its own (fixed-clock, 7:40 AM) message and the
      // bubble drawn after it stayed pending at the tail: every reply sat ABOVE the user's message it
      // answered, and the message showed twice. So the echo (and the reply after it) starts once the
      // answer has been delivered, like a real file watcher noticing the line a moment later.
      setTimeout(() => startReply(sessionId, text, true), getLatency() + 50);
      return { status: 'sent' };
    },
    // /skill-name in a native chat. Only `/review` is refused, the way the real catalog refuses a bare name two plugins share
    // (the `?skillStates=1` fixtures list both), so the "which one did you mean?" question can be raised the way a person raises it.
    invokeSkill: async (_sessionId: string, skill: string) => skill === 'review'
      ? { ok: false as const, reason: 'ambiguous', detail: "Several plugins provide a skill called 'review': alpha-tools:review, beta-tools:review. Use the full name to pick one." }
      : { ok: true as const },
    // Pretend the waiting message was found; the real host decides in main.
    queueRemove: async () => true,
    queueSendNow: async () => true,
    // Model picker (ModelPickerPopup.tsx:304). Real backend rebinds the
    // provider/model on the live session; here it updates the row the status
    // bar and picker read from, so the chip changes on screen. No `subs.*`
    // emit needed — App.tsx:3378 updates its `sessions` state directly from
    // the popup's onNativeModelChanged callback rather than re-listening or
    // re-fetching session.list().
    setBinding: async (sessionId, b) => {
      if (store.refuseWrites) return false;
      store.setState((s) => ({
        ...s,
        sessions: s.sessions.map((x: any) => x.id === sessionId ? { ...x, model: b.modelId, providerId: b.providerId } : x),
      }));
      return true;
    },
    // U11 model-switch popup. `?switchFit=summary` makes every pick ask first
    // (so the popup can be reviewed); `?switchFit=working` also leaves the
    // summary running forever, `?switchFit=error` makes it fail. Default: fits.
    // Card #342: the Context popup's size switch. `?sizeFit=summary` makes a smaller size
    // ask first; `?sizeFit=busy` makes Summarize answer "wait for the reply". Default: fits.
    setContextSize: async (_sessionId: string, _mode: string, summarize?: boolean) => {
      const fit = new URLSearchParams(location.search).get('sizeFit');
      if (fit && !summarize) return { status: 'needs-summary' };
      if (fit === 'busy') return { status: 'failed', reason: 'turn-in-flight' };
      return summarize ? { status: 'changed', summarized: true } : { status: 'changed' };
    },
    // The Effort row (native chats). Real backend saves per chat and republishes the session record;
    // the workbench has no record stream, so the picker keeps its own choice (ModelPickerPopup) and this just answers.
    setEffort: async (_sessionId: string, _effort: string) => ({ status: 'changed' }),
    switchModel: async (sessionId: string, b: { providerId: string; modelId: string }, summarize?: boolean) => {
      const fit = new URLSearchParams(location.search).get('switchFit');
      if (fit && !summarize) return { status: 'needs-summary' };
      if (fit === 'working') return new Promise(() => {});
      if (fit === 'error') return { status: 'failed', reason: 'cannot-fit' };
      if (store.refuseWrites) return { status: 'failed', reason: 'not-live' };
      store.setState((s) => ({
        ...s,
        sessions: s.sessions.map((x: any) => x.id === sessionId ? { ...x, model: b.modelId, providerId: b.providerId } : x),
      }));
      return { status: 'switched' };
    },
    // G-1: the card's Stop just resolves — the gallery fixture stays in its
    // captured state rather than spawning anything real.
    killShell: async (_sessionId: string, _shellId: string) => ({ ok: true }),
    // admin-password (2026-09-26): the fixture stays in its captured state —
    // there is no real sudo/askpass here to actually deliver a password to.
    // `?adminPasswordFail=1` lets a reviewer pin the "ask expired" card state
    // (submit returns false) without needing a real socket to close.
    submitAdminPassword: async (_requestId: string, _password: string) =>
      new URLSearchParams(location.search).get('adminPasswordFail') !== '1',
    // "What the assistant was given": one file's text, read on demand. The real
    // one reads the file and runs the session's own fitter; there is no
    // filesystem here, so the fixtures below stand in — including a genuinely
    // shortened one, because the got/cut comparison is most of what this panel
    // is for and a workbench that only ever shows whole files never renders it.
    sessionContextText: async (_sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) => {
      const fixture = kind === 'project' && id === '/workspace/AGENTS.md'
        ? { path: id, text: '# Workspace\n\n…\n\n[Outlined to fit]', full: '# Workspace\n\nAlways check your work.', truncated: true }
        : kind === 'project' && id === '/workspace/repo/CLAUDE.md'
          ? { path: id, text: '# Project\n\nFollow the task.', full: '# Project\n\nFollow the task.', truncated: false }
          // An Antigravity chat's files (fixtures/agy-session-context.ts): whole, as Antigravity's panel never shows a cut.
          : (kind === 'project' || kind === 'user') && /\/(GEMINI|AGENTS)\.md$/.test(id ?? '')
            ? { path: id!, text: `# ${id!.split('/').slice(-2).join('/')}\n\n- Answer briefly.\n- Ask before deleting anything.`, full: `# ${id!.split('/').slice(-2).join('/')}\n\n- Answer briefly.\n- Ask before deleting anything.`, truncated: false }
          : kind === 'project' ? CONTEXT_TEXT.project
        : kind === 'user' ? CONTEXT_TEXT.user
          : CONTEXT_TEXT.skills[id ?? ''];
      if (!fixture) return { error: 'unreadable' };
      return fixture;
    },
    // The push itself is dispatched straight into the reducer by
    // fixture-loader.ts (the session_context line of a conversation fixture),
    // so nothing here ever fires — this exists to keep the shape identical to
    // preload's, which is what the mock-contract test checks.
    onSessionContext: (_cb: (e: { sessionId: string; context: any }) => void) => () => {},
  };
  // Specialists 1c — roster, model tiers, and the two card actions. Real
  // backend as of Task 8; this is fixture data standing in for a filesystem
  // read + ledger. Tier writes go through `write` so the refused scenario
  // exercises the picker's revert path.
  let tiers = seedDelegatedModels();
  const specialistSubs = new Set<(e: any) => void>();
  const shellSubs = new Set<(e: any) => void>();   // G-1: background command run records
  const specialists = {
    // Task 10: real shape is { definitions, skipped, folders } — the roster
    // hook keys its cache on cwd and the definedBy() provenance line needs
    // `folders.project` to tell a project's own .claude/agents apart from
    // the user's. `skipped` stays empty — none of the seeded fixture rows
    // collide, so there is nothing to demonstrate here yet.
    list: async (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => ({
      definitions: specialistRoster(),
      skipped: [],
      folders: {
        personal: '/home/destin/.youcoded/specialists',
        claudeUser: '/home/destin/.claude/agents',
        project: opts?.cwd ? `${opts.cwd}/.claude/agents` : undefined,
      },
    }),
    getDelegatedModels: async () => tiers,
    setDelegatedModel: (tier: 'budget' | 'frontier', binding: DelegatedModelsView['budget']) =>
      write(() => {
        // The real backend derives the display label from its catalog; the
        // mock does the same from the seeded one so the row never shows an id.
        const label = binding ? (store.getState().catalog.find(c => c.id === binding.modelId)?.label ?? binding.modelId) : '';
        tiers = { ...tiers, [tier]: binding ? { ...binding, label } : null };
      }),
    // Task 10: notes now ride on the run record (no separate 'note' event
    // kind) — append to the run's `notes` and re-emit the WHOLE run, same
    // shape `interrupt` below already used. The reducer derives the
    // Activity-trail row from `run.notes` itself.
    steer: async (sessionId: string, childId: string, text: string) => {
      const run = RUNS.get(childId);
      if (run) {
        const notes = [...(run.notes ?? []), { text, from: 'user' as const, at: Date.now() }];
        const next = { ...run, notes };
        RUNS.set(childId, next);
        for (const cb of specialistSubs) cb({ kind: 'run', sessionId, run: next });
      }
      return { ok: true };
    },
    interrupt: async (sessionId: string, childId: string) => {
      const run = RUNS.get(childId);
      if (run) {
        const next = { ...run, status: 'interrupted' as const, endedAt: Date.now() };
        RUNS.set(childId, next);
        for (const cb of specialistSubs) cb({ kind: 'run', sessionId, run: next });
      }
      return { ok: true };
    },
  };
  const summarySubs = new Set<() => void>();
  const on: Ns<'on'> & {
    sessionMetaChanged: (fn: (id: string, meta: any) => void) => () => void;
    // MOCK_ONLY until batch 2's backend lands the channel on every surface.
    remoteConversationStatus: typeof onRemoteConversationStatus;
    seedChat: (cb: (payload: unknown) => void) => () => void;
  } = {
    sessionLive: (cb) => {
      startupListeners.add(cb);
      if (startup) cb(startupEvent());
      return () => { startupListeners.delete(cb); };
    },
    sessionCreated: (cb) => { subs.created.add(cb); return () => { subs.created.delete(cb); }; },
    // One finished reply nobody has opened yet, so the blue "Response Ready" light can be reviewed. The real answer comes from the computer
    // (main/reply-attention.ts); opening the chat clears it here too (attention.presence below).
    sessionSummary: (cb) => {
      const say = () => cb({ summaries: { 'wb-6': { working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ready: !unseen.opened } } });
      summarySubs.add(say); say();
      return () => { summarySubs.delete(say); };
    },
    sessionDestroyed: (cb) => { subs.destroyed.add(cb); return () => { subs.destroyed.delete(cb); }; },
    sessionRenamed: (cb) => { subs.renamed.add(cb); return () => { subs.renamed.delete(cb); }; },
    sessionMetaChanged: (cb) => { subs.meta.add(cb); return () => { subs.meta.delete(cb); }; },

    // Seeds the chat timelines the moment App subscribes (App.tsx `seedChat`): fixtures replayed through the real reducer and handed in
    // whole. MOCK_ONLY: no real bridge has a seed (a real screen is filled from the computer's record). Fires synchronously rather than
    // on a timer: App's subscribe happens in an effect, so dispatching here lands in the same commit and the timeline is present on
    // first paint instead of flashing empty.
    seedChat: (cb: (payload: unknown) => void) => {
      cb(buildHydratePayload());
      return () => {};
    },
    // Batch 2 (2026-09-10): where the phone's copy of the conversation stands.
    remoteConversationStatus: onRemoteConversationStatus,

    // Fires once, synchronously, same reasoning as chatHydrate above — App's
    // subscribe happens in an effect, so this lands in the same commit instead
    // of a flash of "no usage data yet". Only ever has something to say for
    // 'statusbar-cc' (see statusBarFixtureFor); every other scenario's cb is
    // simply never invoked, matching this channel's unwired-before-Task-9
    // behavior exactly.
    statusData: (cb) => {
      const backupCopyOn = typeof location !== 'undefined' && new URLSearchParams(location.search).get('backupCopy') === '1';
      // `?autoCompact=standard|other|small|off|fixed` gives the practice Claude Code chat real context numbers (main/claude-auto-compact.ts).
      const ccSize = new URLSearchParams(typeof location === 'undefined' ? '' : location.search).get('autoCompact');
      const ccUsed = ccSize === 'small' ? 92_000 : 192_736;
      const autoCompact = ccSize === 'other' ? { size: 600_000, modelWindow: 1_000_000, enabled: true }
        : ccSize === 'small' ? { size: 200_000, modelWindow: 200_000, enabled: true }
          : ccSize === 'off' ? { size: 1_000_000, modelWindow: 1_000_000, enabled: false }
            : { size: 400_000, modelWindow: 1_000_000, enabled: true, ...(ccSize === 'fixed' ? { fixed: true } : {}) };
      const ccStats = { contextTokens: autoCompact.size, contextUsedTokens: ccUsed, autoCompact };
      const fixture = statusBarFixtureFor(activeScenario);
      if (fixture) {
        cb({
          usage: fixture.usage,
          chatgptUsage: chatgptUsageFixture(),
          agyUsage: agyUsagePin() === 'held' ? agyUsageFixture() : null, // see agyUsageFixture: none held at launch by default
          agyNotice: { needed: agyNoticeNeeded(), plugin: true },
          announcement: announcementSwitch(),
          updateStatus: updateStatusSwitch(),
          syncWarnings: [],
          // `?backupCopy=1`: a backup copy is running (the optional status-bar chip's picture).
          copyingBackendIds: backupCopyOn ? ['drive-1'] : [],
          syncInProgress: backupCopyOn,
          contextMap: ccSize ? { 'wb-1': Math.round(100 - (ccUsed / autoCompact.size) * 100) } : {},
          gitBranchMap: {},
          sessionStatsMap: ccSize ? { 'wb-1': ccStats } : fixture.sessionStatsMap,
        });
      }
      return () => {};
    },
  };
  // Fast mode + effort — /fast and /effort UI, and (Task 9) the StatusBar Fast
  // chip, which only renders when `fast` is true AND the session is Claude
  // Code. True only for 'statusbar-cc'; every other scenario gets `fast: false,
  // effort: 'auto'`, which is exactly what App.tsx read before this namespace
  // existed (the untyped `(window.claude as any).modes` access resolved to the
  // catch-all's `[]`, so `m?.fast` was always undefined -> false).
  // Remembers a set() for the page's life, as the real handler keeps a file: a tester
  // who picked Low saw Auto again on reopening and reported it as an app bug (2026-09-26).
  let modesState = { fast: activeScenario === 'statusbar-cc', effort: 'auto' };
  const modes = {
    get: async () => ({ ...modesState }),
    set: async (m: { fast?: boolean; effort?: string }) => { modesState = { ...modesState, ...m }; return { ...modesState }; },
  };
  // Scripted replies: the transcript/hook events a played reply fixture emits
  // (playReply in sendInput above). Same attachment pattern as specialistEvent
  // below — Ns<'on'> doesn't carry these members.
  (on as any).transcriptEvent = (cb: (e: TranscriptEvent) => void) => { subs.transcript.add(cb); return () => { subs.transcript.delete(cb); }; };
  // Probe hook, same shape as __workbenchAppearanceSync: play one transcript
  // event (e.g. a native compact-summary) into the renderer for a screenshot.
  if (typeof window !== 'undefined') (window as any).__workbenchTranscript = (e: TranscriptEvent) => { subs.transcript.forEach((f) => f(e)); return subs.transcript.size; };
  (on as any).hookEvent = (cb: (e: any) => void) => { subs.hook.add(cb); return () => { subs.hook.delete(cb); }; };
  // Specialists 1c: the delegation feed (run records + delivered notes). Not
  // on Ns<'on'> yet (no real channel) — attached separately so the typed
  // members above stay compiler-checked.
  (on as any).specialistEvent = (cb: (e: any) => void) => { specialistSubs.add(cb); return () => { specialistSubs.delete(cb); }; };
  (on as any).agySideUpdate = (_cb: (e: any) => void) => () => {}; // no Antigravity chat exists in the workbench
  (on as any).shellEvent = (cb: (e: any) => void) => { shellSubs.add(cb); return () => { shellSubs.delete(cb); }; };
  return { native, on, specialists, summarySubs, modes };
}
