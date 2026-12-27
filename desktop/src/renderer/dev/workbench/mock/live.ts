import type { NativePermissionMode } from '../../../../shared/permission-types';
import { movesAway } from '../mesh-chats';
import { nativeStartupBlocked, type NativeStartupState } from '../../../../shared/native-startup';
import type { SessionLive } from '../../../../shared/session-live-types';
import type { TranscriptEvent, DelegatedModelsView, SpecialistSaveRequest, SpecialistSaveResult } from '../../../../shared/types';
import { RUNS } from '../specialist-runs';
import { buildHydratePayload } from '../seed-chat';
import { specialistRoster, delegatedModels as seedDelegatedModels } from '../fixtures/specialists';
import { builtinAssistantViews, seedAssistants } from '../fixtures/assistants';
import type { AssistantDraft } from '../../../../shared/assistant-types';
import type { Ns, MockContext } from './context';
import { createSyncMocks } from './sync';
import { createSessionMocks } from './sessions';
import { getLatency, delay } from './latency';
import { updateStatusSwitch, announcementSwitch } from './switches';
import { chatgptUsageFixture, agyUsagePin, agyUsageFixture, agyNoticeNeeded, statusBarFixtureFor } from './usage';

// Workbench fake: what an open chat pushes: native, specialists, modes and `on.*`.

/** File text for the session-context panel's on-demand read; one of each is deliberately shortened, so the
 * got/cut comparison renders. */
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
    // Read whole: the untrimmed counterpart to the trimmed project file.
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
      // A project-folder skill, so the Project tab has one to open.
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
  // Opt-in and wb-2 only, so other practice chats are unchanged.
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
  // `?spendPause=5` photographs the row with an amount set.
  let spendPause: number | null = typeof location === 'undefined' ? null : Number(new URLSearchParams(location.search).get('spendPause')) || null;
  // `?autoCheck=1` photographs the Full auto check switched on.
  let autoCheck = typeof location !== 'undefined' && new URLSearchParams(location.search).get('autoCheck') === '1';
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
        // Identity check: a superseded retry must never settle a newer attempt.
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
    // Permission mode per native session; with no entry the catch-all's `[]` reads as 'unknown' and every chat
    // wears a "PERMISSION UNKNOWN" chip. getPermissionMode is not in the renderer's Window type, so it is spread in.
    ...nativePermission,
    getStepGuard: async () => stepGuard,
    setStepGuard: async (value: number | null) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      stepGuard = value;
      return stepGuard;
    },
    getSpendPause: async () => spendPause,
    setSpendPause: async (value: number | null) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      spendPause = value;
      return spendPause;
    },
    getAutoCheck: async () => autoCheck,
    setAutoCheck: async (value: boolean) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      autoCheck = value;
      return autoCheck;
    },
    // Native sessions send through this channel, not `session.sendInput` (pty-input-gate.ts refuses them).
    send: async (sessionId: string, text: string, _attachments?: string[]) => {
      if (store.refuseWrites) return { status: 'failed', reason: 'not-live' };
      if (sessionId === 'wb-2' && nativeStartupBlocked(startup)) return { status: 'failed', reason: 'initializing' };
      // `?sendRefused=<reason>`: every send is refused, to see its notice and the message kept in the box.
      const refused = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sendRefused') : null;
      if (refused) return { status: 'failed', reason: refused as 'card-waiting' };
      // `?queueSends=1`: answer as if busy, so messages wait in the strip above the box; the strip is
      // renderer-local, so only sending while busy shows it.
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('queueSends') === '1') {
        return { status: 'queued', queueId: `wb-queued-${++queuedSends}` };
      }
      // The echo waits until this answer is delivered (held by `?latency=`): the app draws its bubble only after,
      // so an earlier echo is drawn as a second message and every reply lands above the message it answers.
      setTimeout(() => startReply(sessionId, text, true), getLatency() + 50);
      return { status: 'sent' };
    },
    // Only `/review` is refused, as the real catalog refuses a name two plugins share (`?skillStates=1`).
    invokeSkill: async (_sessionId: string, skill: string) => skill === 'review'
      ? { ok: false as const, reason: 'ambiguous', detail: "Several plugins provide a skill called 'review': alpha-tools:review, beta-tools:review. Use the full name to pick one." }
      : { ok: true as const },
    queueRemove: async () => true,
    queueSendNow: async () => true,
    // The real backend rebinds the live session; here the row is updated so the chip changes.
    setBinding: async (sessionId, b) => {
      if (store.refuseWrites) return false;
      store.setState((s) => ({
        ...s,
        sessions: s.sessions.map((x: any) => x.id === sessionId ? { ...x, model: b.modelId, providerId: b.providerId } : x),
      }));
      return true;
    },
    // `?switchFit=summary` makes every pick ask first; `=working` leaves the summary running; `=error` fails it.
    // `?sizeFit=summary
    // busy` does the same for the Context popup's size switch.
    setContextSize: async (_sessionId: string, _mode: string, summarize?: boolean) => {
      const fit = new URLSearchParams(location.search).get('sizeFit');
      if (fit && !summarize) return { status: 'needs-summary' };
      if (fit === 'busy') return { status: 'failed', reason: 'turn-in-flight' };
      return summarize ? { status: 'changed', summarized: true } : { status: 'changed' };
    },
    // The real backend republishes the session record; the picker keeps its own choice here.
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
    // Stop just resolves; the fixture stays in its captured state.
    killShell: async (_sessionId: string, _shellId: string) => ({ ok: true }),
    // No real sudo here. `?adminPasswordFail=1` pins the "ask expired" state.
    submitAdminPassword: async (_requestId: string, _password: string) =>
      new URLSearchParams(location.search).get('adminPasswordFail') !== '1',
    // One file's text on demand, from the fixtures above.
    sessionContextText: async (_sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) => {
      const fixture = kind === 'project' && id === '/workspace/AGENTS.md'
        ? { path: id, text: '# Workspace\n\n…\n\n[Outlined to fit]', full: '# Workspace\n\nAlways check your work.', truncated: true }
        : kind === 'project' && id === '/workspace/repo/CLAUDE.md'
          ? { path: id, text: '# Project\n\nFollow the task.', full: '# Project\n\nFollow the task.', truncated: false }
          // An Antigravity chat's files are whole: its panel never shows a cut.
          : (kind === 'project' || kind === 'user') && /\/(GEMINI|AGENTS)\.md$/.test(id ?? '')
            ? { path: id!, text: `# ${id!.split('/').slice(-2).join('/')}\n\n- Answer briefly.\n- Ask before deleting anything.`, full: `# ${id!.split('/').slice(-2).join('/')}\n\n- Answer briefly.\n- Ask before deleting anything.`, truncated: false }
          // `?contextImports=1`: each named file shows its own short text.
          : id && /\/(global\.md|style\.md|repo\/CLAUDE\.md)$/.test(id) ? { path: id, text: `# ${id.split('/').pop()}\n\nAnswer briefly.`, full: '', truncated: false }
          : kind === 'project' ? CONTEXT_TEXT.project
        : kind === 'user' ? CONTEXT_TEXT.user
          : CONTEXT_TEXT.skills[id ?? ''];
      if (!fixture) return { error: 'unreadable' };
      return fixture;
    },
    // Never fires (fixture-loader.ts dispatches it into the reducer); present to match preload's shape.
    onSessionContext: (_cb: (e: { sessionId: string; context: any }) => void) => () => {},
  };
  // Specialists. Tier writes go through `write` so the refused scenario exercises the revert path.
  let tiers = seedDelegatedModels();
  const specialistSubs = new Set<(e: any) => void>();
  const shellSubs = new Set<(e: any) => void>();   // background command run records
  // The editor's writes change this list, so a saved or deleted specialist shows at once.
  let roster = specialistRoster();
  const specialists = {
    read: async (id: string) => {
      const d = roster.find((x) => x.id === id);
      if (!d) return { ok: false as const, error: 'That specialist’s file is no longer there.' };
      return { ok: true as const, draft: {
        name: d.displayName, description: d.description, instructions: `You are ${d.displayName}. Report what you found, with file paths.`,
        access: d.charter === 'read-write' ? 'can-edit' as const : 'read-only' as const, model: d.modelPreference ?? 'budget' as const,
      } };
    },
    save: async (req: SpecialistSaveRequest): Promise<SpecialistSaveResult> => {
      const name = req.name.trim();
      if (!name) return { ok: false, field: 'name', error: 'Give it a name.' };
      if (roster.some((d) => d.id !== req.id && d.displayName.toLowerCase() === name.toLowerCase())) {
        return { ok: false, field: 'name', error: `A specialist called “${name}” already exists. Choose another name.` };
      }
      if (!(await write(() => {})).ok) return { ok: false, error: 'The specialist could not be saved.' };
      const id = req.id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const row = {
        id, displayName: name, description: req.description, source: 'personal' as const, grantScope: 'user' as const,
        charter: req.access === 'can-edit' ? 'read-write' as const : 'read-only' as const,
        allowedTools: req.access === 'can-edit' ? ['Read', 'Write', 'Edit', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep'],
        path: `/home/destin/.youcoded/specialists/${id}.md`, warnings: [], offered: true,
        ...(req.model === 'budget' ? {} : { modelPreference: req.model }),
      };
      roster = req.id ? roster.map((d) => (d.id === id ? row : d)) : [...roster, row];
      return { ok: true, id };
    },
    delete: async (id: string) => {
      const res = await write(() => { roster = roster.filter((d) => d.id !== id); });
      return res.ok ? { ok: true as const } : { ok: false as const, error: 'The specialist could not be deleted.' };
    },
    // Real shape is { definitions, skipped, folders }; definedBy() needs `folders.project`.
    list: async (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => ({
      definitions: roster,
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
        // The label comes from the catalog, so the row never shows an id.
        const label = binding ? (store.getState().catalog.find(c => c.id === binding.modelId)?.label ?? binding.modelId) : '';
        tiers = { ...tiers, [tier]: binding ? { ...binding, label } : null };
      }),
    // Notes ride the run record: append and re-emit the WHOLE run.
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
  // Your assistants: the two built-ins and two of the person's own, kept for the page's life.
  let ownAssistants = seedAssistants();
  const assistants = {
    list: async () => ({ assistants: [...builtinAssistantViews(), ...ownAssistants], skipped: [] }),
    save: async (draft: AssistantDraft) => {
      if (!draft.name.trim()) return { ok: false as const, field: 'name' as const, error: 'Give it a name.' };
      if (!draft.instructions.trim()) return { ok: false as const, field: 'instructions' as const, error: 'Write what it should do.' };
      const id = draft.id ?? `own-${ownAssistants.length + 1}`;
      ownAssistants = [...ownAssistants.filter((a) => a.id !== id), { ...draft, id, builtin: false }];
      return { ok: true as const, id };
    },
    remove: async (id: string) => { ownAssistants = ownAssistants.filter((a) => a.id !== id); return { ok: true as const }; },
  };
  // Outside agents. `?linked=none`: nothing on this computer.
  let linked = typeof location !== 'undefined' && new URLSearchParams(location.search).get('linked') === 'none' ? [] : [
    { id: 'opencode', name: 'OpenCode', command: 'opencode acp', enabled: true, custom: false, found: true },
    { id: 'gemini', name: 'Gemini CLI', command: 'gemini --acp', enabled: false, custom: false, found: true },
    { id: 'Night runner', name: 'Night runner', command: 'night-runner acp', enabled: false, custom: true, found: false },
  ];
  const linkedOk = () => ({ ok: true as const, agents: linked });
  const linkedAgents: Ns<'linkedAgents'> = {
    list: async () => linked,
    setEnabled: async (id, enabled) => { linked = linked.map((a) => (a.id === id ? { ...a, enabled } : a)); return linkedOk(); },
    add: async (name, command) => { linked = [...linked, { id: name, name, command, enabled: false, custom: true, found: true }]; return linkedOk(); },
    remove: async (id) => { linked = linked.filter((a) => a.id !== id); return linkedOk(); },
  };
  // `?lights=notify`: one conversation for each word the assistant or the app can put on a light.
  const light = (s: Record<string, unknown>) => ({ working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ready: false, ...s });
  const PRACTICE_LIGHTS: Record<string, ReturnType<typeof light>> = typeof location === 'undefined' || new URLSearchParams(location.search).get('lights') !== 'notify' ? {} : {
    'wb-1': light({ working: true, note: 'Draft ready' }),
    'wb-3': light({ awaitingCount: 1, haltedCount: 1, alerts: 1, note: 'Needs your answer' }),
    'wb-4': light({ mayNeedYou: true }),
    'wb-5': light({ ready: true, note: 'Tests passing' }),
  };
  const summarySubs = new Set<() => void>();
  const on: Ns<'on'> & {
    sessionMetaChanged: (fn: (id: string, meta: any) => void) => () => void;
    remoteConversationStatus: typeof onRemoteConversationStatus;
    seedChat: (cb: (payload: unknown) => void) => () => void;
  } = {
    sessionLive: (cb) => {
      startupListeners.add(cb);
      if (startup) cb(startupEvent());
      return () => { startupListeners.delete(cb); };
    },
    sessionCreated: (cb) => { subs.created.add(cb); return () => { subs.created.delete(cb); }; },
    // One finished reply nobody has opened, for the blue "Response Ready" light (main/reply-attention.ts).
    sessionSummary: (cb) => {
      const say = () => cb({ summaries: { 'wb-6': { working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ready: !unseen.opened }, ...PRACTICE_LIGHTS } });
      summarySubs.add(say); say();
      return () => { summarySubs.delete(say); };
    },
    sessionDestroyed: (cb) => {
      subs.destroyed.add(cb);
      // `?mesh=chats-project&moved=1`: the second open chat moves to another computer and no new tab is ever named
      if (movesAway()) setTimeout(() => (cb as (...a: unknown[]) => void)('wb-2', 0, null, true, 'claude-code:wb-mc-3'), 1500);
      return () => { subs.destroyed.delete(cb); };
    },
    sessionReplaced: (cb) => { subs.handedOver.add(cb); return () => { subs.handedOver.delete(cb); }; },
    sessionRenamed: (cb) => { subs.renamed.add(cb); return () => { subs.renamed.delete(cb); }; },
    sessionMetaChanged: (cb) => { subs.meta.add(cb); return () => { subs.meta.delete(cb); }; },

    // Seeds the timelines when App subscribes. Synchronous: the subscribe is in an effect, so the timeline is
    // there on first paint. No real bridge has a seed.
    seedChat: (cb: (payload: unknown) => void) => {
      cb(buildHydratePayload());
      return () => {};
    },
    // Where the phone's copy of the conversation stands.
    remoteConversationStatus: onRemoteConversationStatus,

    // Synchronous, so there is no "no usage data" flash. Only 'statusbar-cc' has data.
    statusData: (cb) => {
      const backupCopyOn = typeof location !== 'undefined' && new URLSearchParams(location.search).get('backupCopy') === '1';
      // `?autoCompact=standard
      // other
      // small
      // off
      // fixed`: real context numbers on the practice Claude Code chat.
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
  // /fast, effort and the Fast chip; true only for 'statusbar-cc'. A set() lasts the page's life, or the pick
  // looks forgotten on reopening.
  let modesState = { fast: activeScenario === 'statusbar-cc', effort: 'auto' };
  const modes = {
    get: async () => ({ ...modesState }),
    set: async (m: { fast?: boolean; effort?: string }) => { modesState = { ...modesState, ...m }; return { ...modesState }; },
  };
  // Events a played reply fixture emits (not on Ns<'on'>).
  (on as any).transcriptEvent = (cb: (e: TranscriptEvent) => void) => { subs.transcript.add(cb); return () => { subs.transcript.delete(cb); }; };
  // Play one transcript event into the renderer, for a screenshot.
  if (typeof window !== 'undefined') (window as any).__workbenchTranscript = (e: TranscriptEvent) => { subs.transcript.forEach((f) => f(e)); return subs.transcript.size; };
  (on as any).hookEvent = (cb: (e: any) => void) => { subs.hook.add(cb); return () => { subs.hook.delete(cb); }; };
  // The delegation feed, attached separately so the typed members stay compiler-checked.
  (on as any).specialistEvent = (cb: (e: any) => void) => { specialistSubs.add(cb); return () => { specialistSubs.delete(cb); }; };
  (on as any).agySideUpdate = (_cb: (e: any) => void) => () => {}; // no Antigravity chat exists in the workbench
  (on as any).shellEvent = (cb: (e: any) => void) => { shellSubs.add(cb); return () => { shellSubs.delete(cb); }; };
  return { native, on, specialists, assistants, linkedAgents, summarySubs, modes };
}
