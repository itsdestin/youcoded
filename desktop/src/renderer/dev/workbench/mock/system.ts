import type { UpdateInstallProgressEvent, UpdateLaunchResult } from '../../../../shared/update-install-types';
import { triggerTip } from '../../../components/guide/tips';
import { type Ns, focusSessionSubs, type MockContext } from './context';
import { updateStatusSwitch } from './switches';

// Workbench fake: setup, updates, defaults, dev tools, the buddy and the shell.

export function createSystemMocks(ctx: MockContext) {
  const { store, activeScenario, restartAsk } = ctx;
  // `?gpus=2` pretends to have two graphics chips, so Settings → Performance appears.
  const twoGpus = typeof location !== 'undefined' && new URLSearchParams(location.search).get('gpus') === '2';
  let preferPowerSaving = false;
  // Not `performance`: that would shadow the browser's own.
  const perfMock = {
    get: async () => ({
      preferPowerSaving,
      appliedAtLaunch: false,
      multiGpuDetected: twoGpus,
      gpuList: twoGpus ? ['AMD Radeon 8060S (built in)', 'NVIDIA GeForce RTX 4070 Laptop GPU'] : ['AMD Radeon 8060S (built in)'],
    }),
    set: async (value: boolean) => { if (store.refuseWrites) throw new Error('refused'); preferPowerSaving = value; return { ok: true as const }; },
    // `?lighterOffer=1`: no graphics chip.
    drawing: async (opts?: { claim?: boolean }) => {
      const withoutGpu = typeof location !== 'undefined' && new URLSearchParams(location.search).get('lighterOffer') === '1';
      return opts?.claim ? { withoutGpu, claimed: withoutGpu } : { withoutGpu };
    },
    onDrawingChanged: (_cb: (state: { withoutGpu: boolean }) => void) => () => {},
  };
  // Tickets and contribution setup; the catch-all's `[]` leaves those screens with no outcome. `refused`
  // drives the failure side.
  const SETUP_MS = 2500;
  // Setup belongs to main, so closing the dialog cannot cancel it. `?devCopy=ready`: the code is already here.
  const copyReady = typeof location !== 'undefined' && new URLSearchParams(location.search).get('devCopy') === 'ready';
  let setupState: 'idle' | 'running' | 'ready' | 'failed' = copyReady ? 'ready' : 'idle';
  const ticketHold = () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('ticket') === 'hold';
  let setupPath = copyReady ? '/home/destin/YouCoded/Development/youcoded-workspace' : '';
  let setupError = '';
  const devMock = {
    // So evidence and a submission result need no log, provider or token.
    logTail: async (_n?: number) =>
      [
        '[14:22:07] session 7f3a started · model opus-5',
        '[14:22:09] transcript watcher attached',
        '[14:31:44] artifacts: write refused, no modification token',
        '[14:31:44]   at write-authorization.ts:143',
      ].join('\n'),
    summarizeIssue: async (input: { description?: string }) => ({
      title: 'Saving an edited file fails after the refresh times out',
      summary: input?.description ?? '',
      flagged_strings: [] as string[],
    }),
    submitIssue: async (a?: { browserOnly?: boolean }) => {
      // `?ticket=hold`: the send never answers.
      if (ticketHold()) return new Promise<never>(() => {});
      // The attachment route finishes in the browser in every scenario.
      if (a?.browserOnly) {
        return { ok: false as const, needsBrowser: true as const, truncated: false,
          fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new?title=Settings+text+is+cut+off' };
      }
      // `?network=offline`: the request's own error, passed through.
      if (new URLSearchParams(location.search).get('network') === 'offline') {
        return { ok: false as const, error: 'getaddrinfo ENOTFOUND api.github.com',
          fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new' };
      }
      return activeScenario === 'refused'
        // A real, actionable failure: GitHub refusing the credential.
        ? { ok: false as const, error: 'GitHub did not create the ticket (401): Bad credentials.',
            fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new' }
        : { ok: true as const, url: 'https://github.com/itsdestin/youcoded/issues/471' };
    },

    // The path matters: ~/YouCoded/Development, never Projects (those sync with `git add -A`, ~1GB). The 2.5s
    // wait is deliberate, not the latency knob: real setup takes minutes and the progress state must be seen.
    setupWorkspace: () => {
      setupState = 'running';
      // `?ticket=hold`: setup never finishes.
      if (ticketHold()) return new Promise<never>(() => {});
      return new Promise(resolve => setTimeout(() => {
        if (activeScenario === 'refused') {
          setupState = 'failed';
          // git's own words, as dev-tools.ts keeps them.
          setupError = "git exited with code 128 — fatal: unable to access 'https://github.com/itsdestin/youcoded-dev/': Could not resolve host: github.com";
          resolve({ ok: false as const, error: setupError });
        } else {
          setupState = 'ready';
          setupPath = '/home/destin/YouCoded/Development/youcoded-workspace';
          resolve({ ok: true as const, path: setupPath });
        }
      }, SETUP_MS));
    },
    // A status read, not a progress stream: setup carries on after the dialog closes and reopening asks.
    setupStatus: async () => ({ state: setupState, path: setupPath, error: setupError }),
    // `?devOpen=fail`: rejected as Electron rejects an IPC call, with a real reason.
    openSessionIn: async (_a?: { cwd: string; initialInput?: string }) => {
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('devOpen') === 'fail') {
        throw new Error("Error invoking remote method 'dev:open-session-in': Error: spawn claude ENOENT");
      }
      return { id: 'wb-dev-session' };
    },
    clearSetupStatus: async () => { if (setupState !== 'running') { setupState = 'idle'; setupPath = ''; setupError = ''; } },
  };
  const defaults: Ns<'defaults'> = {
    get: async () => store.getState().defaults,
    // The real defaults:set answers the saved record.
    set: async (updates) => {
      if (store.refuseWrites) return null;
      store.setState((s) => ({ ...s, defaults: { ...s.defaults, ...updates } }));
      return store.getState().defaults as any;
    },
  };
  // openPath resolves '' on success and an error string on failure; the catch-all's truthy `[]` shows an empty
  // error box.
  const shell: Ns<'shell'> = {
    openPath: async () => '',
    // Never open a real page from the practice app (it hangs the screenshot run); record the URL on
    // `window.__workbenchOpenedUrls`.
    openExternal: async (url: string) => {
      const w = globalThis as unknown as { __workbenchOpenedUrls?: string[] };
      (w.__workbenchOpenedUrls ??= []).push(url);
      console.info(`[workbench] would open ${url} (the practice app opens no outside pages)`);
    },
  };
  // MUST be hand-written: App routes to onboarding on `currentStep !== 'COMPLETE'`, so a stubbed `[]` enters
  // the wizard and crashes. Shape: shared/first-run-types.ts. `?firstRun=<STEP>` shows a step.
  const firstRunStep = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('firstRun')) || 'COMPLETE';
  // `?guide=tour` = the wizard just finished; `=tips` arms tips and forgets reads; `=tip:<id>` fires one.
  // With no flag the tour debt is cleared, or a later shot comes back with the tour over it.
  const guideFlag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('guide') : null;
  // `?layout=default
  // floating
  // float` seeds the Layout choice before boot; cleared without the flag.
  const layoutFlag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('layout') : null;
  if (typeof localStorage !== 'undefined') {
    try {
      if (layoutFlag === 'default' || layoutFlag === 'floating' || layoutFlag === 'float') localStorage.setItem('youcoded-look-overrides', JSON.stringify({ chromeStyle: layoutFlag }));
      else localStorage.removeItem('youcoded-look-overrides');
    } catch { /* benign: a blocked storage just leaves the theme's own layout */ }
  }
  if (typeof localStorage !== 'undefined') {
    try {
      if (guideFlag === 'tour') localStorage.setItem('youcoded-guide-pending', '1');
      else localStorage.removeItem('youcoded-guide-pending');
      if (guideFlag) {
        localStorage.removeItem('youcoded-tips-seen');
        localStorage.setItem('youcoded-tips-armed', '1');
        if (guideFlag.startsWith('tip:')) setTimeout(() => triggerTip(guideFlag.slice(4)), 1500);
      }
    } catch { /* benign: the workbench works without it */ }
  }
  // `?claudeInstall=installing`, `?localFit=tight`, `?localDownload=downloading
  // stopped`.
  const firstRunParams = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const localFitTight = firstRunParams.get('localFit') === 'tight';
  const localDownloadPin = firstRunParams.get('localDownload');
  // `?prereqs=installing
  // done`: the setup checklist; Node.js and Claude Code are skipped rows.
  const prereqsPin = firstRunParams.get('prereqs');
  // `?prereqs=failed`: the raw message a failed Git download produces.
  const setupChecklist = prereqsPin === 'installing' || prereqsPin === 'done' || prereqsPin === 'failed'
    ? {
        prerequisites: [
          { name: 'node', displayName: 'Node.js', status: 'skipped' },
          prereqsPin === 'installing'
            ? { name: 'git', displayName: 'Git', status: 'installing' }
            : prereqsPin === 'failed'
              ? { name: 'git', displayName: 'Git', status: 'failed' }
              : { name: 'git', displayName: 'Git', status: 'installed', version: 'git version 2.56.0' },
          { name: 'claude', displayName: 'Claude Code', status: 'skipped' },
          { name: 'auth', displayName: 'Sign in', status: 'waiting' },
        ],
        overallProgress: prereqsPin === 'installing' ? 0 : 45,
      }
    : null;
  const firstRun = {
    // The same curated card `models.curated` serves.
    localSetup: async () => ({
      suggested: localFitTight
        ? { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.' }
        : { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google — sees images.' },
    }),
    connectLocalApp: async () => ({ ok: true }),
    localDownload: async () => (localDownloadPin === 'downloading'
      ? { state: 'downloading', modelLabel: 'Qwen3.5 9B', percent: 42, minutesLeft: 6, downloadId: 'wb-dl', modelId: 'wb-setup' }
      : localDownloadPin === 'stopped'
        ? { state: 'stopped', modelLabel: 'Qwen3.5 9B', percent: 42, minutesLeft: null, problem: 'The download is paused.', modelId: 'wb-setup' }
        : null),
    resumeLocalDownload: async () => true,
    continueWithoutGit: async () => {},
    // With `phoneBackend` pinned the assistant is not up, so it never answers.
    getState: async () => (firstRunParams.get('phoneBackend') ? new Promise<never>(() => {}) : {
      currentStep: firstRunStep,
      prerequisites: setupChecklist?.prerequisites ?? (firstRunParams.get('claudeInstall') === 'installing'
        ? [{ name: 'claude', displayName: 'Claude Code', status: 'installing' }]
        : []),
      overallProgress: setupChecklist?.overallProgress ?? 100,
      // `?online=0`: sign-in pressed with no internet.
      ...(firstRunStep === 'AUTHENTICATE' && firstRunParams.get('online') === '0' ? { lastError: 'No internet connection. Connect, then try again.', lastErrorOffline: true } : {}),
      ...(prereqsPin === 'failed' ? { lastError: 'Error: HTTP 503 downloading https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.1/PortableGit-2.56.0-64-bit.7z.exe' } : {}),
      statusMessage: '',
      // `?authMode=chatgpt
      // oauth
      // apikey` pins the sign-in screen's in-flight state.
      authMode: (typeof location !== 'undefined' && new URLSearchParams(location.search).get('authMode')) || 'none',
      // `?claudeStage=ready
      // download`: the first-start progress box.
      ...(firstRunParams.get('claudeStage') === 'ready' ? { claudeInstall: { stage: 'ready' } }
        : firstRunParams.get('claudeStage') === 'download' ? { claudeInstall: { stage: 'download', ratio: 0.42, mb: 119 } }
        : firstRunParams.get('claudeStage') === 'tools' ? { claudeInstall: { stage: 'tools', toolsDone: 14, toolsTotal: 38 } } : {}),
      authComplete: true,
    }),
  };
  // The buddy, mirroring preload.ts. `?buddyHelper=` picks the desktop:
  //   installed       KDE Wayland, helper in place (default)
  //   available       KDE Wayland, helper not added
  //   none            Wayland the helper cannot serve
  //   not-needed      Windows/macOS/X11: no helper UI
  //   not-needed-installed  same, with a helper left from Wayland: only Remove helper
  const buddyHelperMode = (typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('buddyHelper')) || 'installed';
  // `needed` decides whether any helper UI exists.
  const buddyHelperNeeded = !buddyHelperMode.startsWith('not-needed');
  let buddyHelperInstalled = buddyHelperMode === 'installed' || buddyHelperMode === 'not-needed-installed';
  const buddyHelperSupported = buddyHelperNeeded && buddyHelperMode !== 'none';
  let buddyDismissed = false;
  let buddyViewed: string | null = null;
  const buddyStatusSubs = new Set<(s: unknown) => void>();
  const pushBuddyStatus = () => {
    const snap = { dismissed: buddyDismissed };
    buddyStatusSubs.forEach((cb) => cb(snap));
  };
  const buddy = {
    getStatus: async () => ({ dismissed: buddyDismissed }),
    // Main's refusal (buddyShowRefusal), verbatim.
    show: async () => {
      if (buddyHelperNeeded && !buddyHelperInstalled) {
        return {
          ok: false as const,
          reason: 'The buddy needs its KDE helper on this desktop, and the helper is not running.',
        };
      }
      buddyDismissed = false;
      pushBuddyStatus();
      return { ok: true as const };
    },
    hide: async () => {},
    dismiss: async () => { buddyDismissed = true; pushBuddyStatus(); },
    onStatusChanged: (cb: (s: unknown) => void) => {
      buddyStatusSubs.add(cb);
      return () => buddyStatusSubs.delete(cb);
    },
    // The buddy chat window's calls for `?view=buddy-chat`; subscribe is a no-op.
    getViewedSession: async () => buddyViewed ?? (typeof location !== 'undefined' ? new URLSearchParams(location.search).get('buddySession') : null) ?? store.getState().sessions[0]?.id ?? null,
    setSession: async (sessionId: string) => { buddyViewed = sessionId; },
    toggleChatSize: async () => {},
    toggleChat: async () => {},
    onChatState: () => () => {},
    onChatSize: () => () => {},
    onAttachFile: () => () => {},
    onAttentionSummary: () => () => {},
    onSeenInBuddy: () => () => {},
    onFocusSession: (cb: (sessionId: string) => void) => {
      focusSessionSubs.add(cb);
      return () => { focusSessionSubs.delete(cb); };
    },
    // needed = the app cannot move its own windows; supported = KDE 6 Wayland; installed is reported even when
    // not needed, so Remove helper stays reachable.
    helperStatus: async () => ({
      needed: buddyHelperNeeded,
      supported: buddyHelperSupported,
      installed: buddyHelperInstalled,
    }),
    // Fails on a non-KDE desktop.
    installHelper: async () => {
      if (!buddyHelperSupported) return { ok: false as const };
      buddyHelperInstalled = true;
      return { ok: true as const };
    },
    // The buddy is switched off after removal.
    removeHelper: async () => {
      // Gated on installed, not supported: a leftover helper must be removable.
      if (!buddyHelperInstalled) return { ok: false as const };
      buddyHelperInstalled = false;
      return { ok: true as const };
    },
  };
  // The catch-all's truthy `[]` from getCachedDownload jumps to "Launch Installer". Installer output is scripted.
  const updateInstall = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('updateInstall') : null;
  const updateInstallListeners = new Set<(event: UpdateInstallProgressEvent) => void>();
  // `?autoInstall=off`: the switch off.
  let autoInstall = typeof location === 'undefined' || new URLSearchParams(location.search).get('autoInstall') !== 'off';
  const update = {
    onInstallProgress: (handler: (event: UpdateInstallProgressEvent) => void) => {
      updateInstallListeners.add(handler);
      return () => { updateInstallListeners.delete(handler); };
    },
    // ?update=ready* is 1.3.2 → 1.4.0, so its notes are 1.4.0's.
    changelog: async () => updateStatusSwitch()?.downloaded ? ({
      markdown: '## 1.4.0\n\n- Updates download by themselves and install when you quit.\n- Clearer messages when a reply fails.\n\n## 1.3.2\n\n- Fixes for the file viewer.',
      entries: [
        { version: '1.4.0', date: '2026-10-29', body: '- Updates download by themselves and install when you quit.\n- Clearer messages when a reply fails.' },
        { version: '1.3.2', date: '2026-10-20', body: '- Fixes for the file viewer.' },
      ],
      fromCache: false,
    }) : ({
      // The real file's top lines, so it shows they stay hidden.
      markdown: '# Changelog\n\nAll notable changes to YouCoded are documented in this file.\n\n## [Unreleased]\n\n## [1.3.4] — 2026-11-19\n\nA rebuilt buddy, a much smoother app, Office Home and faster local models.\n\n## [1.3.3] — 2026-11-02\n\n- Fixes for the file viewer.\n\n## [1.3.0] — 2026-09-11\n\n- Clearer messages when something goes wrong.',
      entries: [
        { version: '1.3.4', date: '2026-11-19', body: 'A rebuilt buddy, a much smoother app, Office Home and faster local models.' },
        { version: '1.3.3', date: '2026-11-02', body: '- Fixes for the file viewer.' },
        { version: '1.3.0', date: '2026-09-11', body: '- Clearer messages when something goes wrong.' },
      ],
      fromCache: false,
    }),
    getCachedDownload: async () => updateInstall ? { filePath: '/tmp/youcoded-1.3.0.pacman', version: '1.3.0' } : null,
    // `effective: false`: a release build that never chose.
    getBetaChannel: async () => ({ betaChannel: null, effective: false }),
    setBetaChannel: async (enabled: boolean) => ({ betaChannel: enabled, effective: enabled }),
    // On unless turned off; supported:false hides the row.
    getAutoInstall: async () => ({ supported: true as const, enabled: autoInstall }),
    setAutoInstall: async (enabled: boolean) => { autoInstall = enabled; return { supported: true as const, enabled }; },
    // With sessions open it asks through the close prompt; parked after "yes" so "Restarting…" can be reviewed.
    restartToUpdate: async (): Promise<{ restarting: boolean }> => {
      const sessions = store.getState().sessions.length;
      if (sessions > 0 && restartAsk.listener) {
        const restarting = await new Promise<boolean>((resolve) => {
          restartAsk.settle = resolve;
          restartAsk.listener!({ requestId: 'workbench-update-restart', sessions, reason: 'update' });
        });
        restartAsk.settle = null;
        if (!restarting) return { restarting: false };
      }
      return new Promise(() => {});
    },
    // `?updateDownloadError=<code>`: refused as main refuses it (update-installer.ts `<code>: <detail>`).
    download: async () => {
      const code = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('updateDownloadError') : null;
      if (code) throw new Error(`${code}: refusing rollback: 1.3.0 < highest installed 1.3.4`);
      return { jobId: 'wb-update-1', filePath: '/home/destin/Downloads/YouCoded-1.3.0.AppImage' };
    },
    cancel: async () => undefined,
    launch: async (jobId: string): Promise<UpdateLaunchResult> => {
      if (!updateInstall) return { success: true, quitPending: false, fallback: 'browser' };
      if (updateInstall === 'failed') return {
        success: false, error: 'install-failed',
        command: 'sudo pacman -U /tmp/youcoded-1.3.0.pacman',
        output: 'error: failed to init transaction (unable to lock database)\nerror: could not lock database: File exists',
      };
      if (updateInstall === 'timeout') return {
        success: false, error: 'install-timeout', output: 'Running post-install hooks…',
      };
      const phase = updateInstall === 'authorizing' ? 'authorizing' : updateInstall === 'restarting' ? 'restarting' : 'installing';
      const event: UpdateInstallProgressEvent = {
        jobId, phase,
        output: phase === 'authorizing' ? '' : 'checking package integrity…\nloading package files…\nupgrading youcoded…\nRunning post-install hooks…',
      };
      for (const handler of updateInstallListeners) handler(event);
      return new Promise(() => {}); // parked at this real lifecycle stage for a stable photo
    },
  };
  return { localFitTight, defaults, firstRun, shell, buddy, perfMock, update, devMock };
}
