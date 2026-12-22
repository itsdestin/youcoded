import type { UpdateInstallProgressEvent, UpdateLaunchResult } from '../../../../shared/update-install-types';
import { triggerTip } from '../../../components/guide/tips';
import { type Ns, focusSessionSubs, type MockContext } from './context';
import { updateStatusSwitch } from './switches';

// Workbench fake: setup, updates, defaults, dev tools, the buddy and the shell.

export function createSystemMocks(ctx: MockContext) {
  const { store, activeScenario, restartAsk } = ctx;
  // Settings → Performance only appears on a computer with two graphics chips.
  // `?gpus=2` pretends to be one, so the row and its popup can be opened and
  // photographed (`shoot settings/performance`); without it the row stays
  // hidden, exactly as on a one-chip machine.
  const twoGpus = typeof location !== 'undefined' && new URLSearchParams(location.search).get('gpus') === '2';
  let preferPowerSaving = false;
  // Named perfMock: a local `performance` would shadow the browser's own for
  // everything else in this function.
  const perfMock = {
    get: async () => ({
      preferPowerSaving,
      appliedAtLaunch: false,
      multiGpuDetected: twoGpus,
      gpuList: twoGpus ? ['AMD Radeon 8060S (built in)', 'NVIDIA GeForce RTX 4070 Laptop GPU'] : ['AMD Radeon 8060S (built in)'],
    }),
    set: async (value: boolean) => { if (store.refuseWrites) throw new Error('refused'); preferPowerSaving = value; return { ok: true as const }; },
    // `?lighterOffer=1` plays a computer drawing without its graphics chip (the Reduce visual effects offer).
    drawing: async (opts?: { claim?: boolean }) => {
      const withoutGpu = typeof location !== 'undefined' && new URLSearchParams(location.search).get('lighterOffer') === '1';
      return opts?.claim ? { withoutGpu, claimed: withoutGpu } : { withoutGpu };
    },
    onDrawingChanged: (_cb: (state: { withoutGpu: boolean }) => void) => () => {},
  };
  // Development: tickets and the contribution workspace (design
  // 2026-09-08-error-states-development). `dev` was in NAMESPACES but had no
  // hand-written impl, so every call fell through to the catch-all and answered
  // `[]` — which is why the approved screens have no working buttons and no
  // outcome states at all. A ticket screen whose Submit resolves to `[]` can
  // never show sent, failed or opened-in-browser.
  //
  // The `refused` scenario drives the FAILURE side of each flow, so the deck can
  // capture it from the toolbar rather than from a bespoke query parameter.
  // Long enough that the setting-up state is a state you can look at, short
  // enough not to stall a capture run.
  const SETUP_MS = 2500;
  // Main-process state in the real thing: setup is not owned by the dialog, so
  // closing it cannot cancel setup and reopening can ask where it got to.
  // `?devCopy=ready`: YouCoded's code is already on this computer from an earlier run — the
  // real app now finds it on disk (dev-tools.ts findManagedWorkspace), so Contribute opens on
  // "ready" with no download.
  const copyReady = typeof location !== 'undefined' && new URLSearchParams(location.search).get('devCopy') === 'ready';
  let setupState: 'idle' | 'running' | 'ready' | 'failed' = copyReady ? 'ready' : 'idle';
  const ticketHold = () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('ticket') === 'hold';
  let setupPath = copyReady ? '/home/destin/YouCoded/Development/youcoded-workspace' : '';
  let setupError = '';
  const devMock = {
    // Real channels (dev:log-tail, dev:diagnostics, dev:summarize-issue,
    // dev:submit-issue in preload.ts) — faked so the workbench has evidence text
    // and a submission result without a log file, a provider or a GitHub token.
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
      // `?ticket=hold`: the send never answers, so the "Sending your ticket" state can be
      // photographed (it otherwise flashes past in 0 ms).
      if (ticketHold()) return new Promise<never>(() => {});
      // The attachment route finishes in the browser whatever the scenario — that is
      // the point of it, not a degraded outcome.
      if (a?.browserOnly) {
        return { ok: false as const, needsBrowser: true as const, truncated: false,
          fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new?title=Settings+text+is+cut+off' };
      }
      // `?network=offline`: what the real send answers with no network — the request's own
      // error, passed through untouched (dev-tools.ts submitIssue's catch). Never a guess.
      if (new URLSearchParams(location.search).get('network') === 'offline') {
        return { ok: false as const, error: 'getaddrinfo ENOTFOUND api.github.com',
          fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new' };
      }
      return activeScenario === 'refused'
        // A failure the user can act on, and one this flow can actually produce:
        // GitHub refusing the credential. Never a guessed cause.
        ? { ok: false as const, error: 'GitHub did not create the ticket (401): Bad credentials.',
            fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new' }
        : { ok: true as const, url: 'https://github.com/itsdestin/youcoded/issues/471' };
    },

    // Real since 2026-09-10 (dev-tools.ts's setupManagedWorkspace). Kept fake here
    // because the workbench has no git, no network and no ~/YouCoded — it still
    // needs a setup that "runs" for 2.5s and a status it can answer.
    //
    // The path MATTERS and is not decoration: ~/YouCoded/Development, never
    // ~/YouCoded/Projects. Every folder under Projects becomes a synced space and
    // the transport stages with `git add -A`, so the real code refuses that folder
    // to avoid pushing ~1GB to the user's backup. A fixture that shows the forbidden
    // path teaches the wrong thing to everyone who reads the screen (code review C14).
    // WHY the fixed wait, rather than the latency knob: this clones five
    // repositories and installs their dependencies. It takes MINUTES in reality,
    // and a mock that resolves in 150ms means the setting-up state — progress
    // lines and all — flashes past and is never actually reviewed. That is the
    // exact failure the latency knob exists to prevent, one size too small.
    setupWorkspace: () => {
      setupState = 'running';
      // `?ticket=hold`: setup never finishes, so "Setting up a working copy" can be photographed.
      if (ticketHold()) return new Promise<never>(() => {});
      return new Promise(resolve => setTimeout(() => {
        if (activeScenario === 'refused') {
          setupState = 'failed';
          // WHY git's own words (submit-ticket-5#ST5-9): the practice failure must read like the
          // real one — dev-tools.ts keeps the failing step's last lines — so a picture of the
          // screen shows what a user would actually meet, not a tidied-up sentence.
          setupError = "git exited with code 128 — fatal: unable to access 'https://github.com/itsdestin/youcoded-dev/': Could not resolve host: github.com";
          resolve({ ok: false as const, error: setupError });
        } else {
          setupState = 'ready';
          setupPath = '/home/destin/YouCoded/Development/youcoded-workspace';
          resolve({ ok: true as const, path: setupPath });
        }
      }, SETUP_MS));
    },
    // Real since 2026-09-10 too. WHY a status read rather than a progress stream
    // (Destin, R6-24 2026-09-10):
    // he asked for one line plus "you can close this and setup carries on in the
    // background". That sentence is only true if setup is owned by the main process
    // and the screen can ASK what it is doing when it reopens. A per-step progress
    // feed cannot answer that question — reopening would show nothing.
    setupStatus: async () => ({ state: setupState, path: setupPath, error: setupError }),
    // `?devOpen=fail`: the new conversation can't start — rejected the way Electron rejects a
    // failed IPC call, with a real-world reason (the CLI missing), so the screen's wording is
    // judged against the text a user could really get (submit-ticket-5#ST5-9).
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
    // WHY (2026-09-30 one-core R3-1): the real defaults:set answers the saved record (null when it
    // could not write), and the contract now says so; the fake used to answer { ok }.
    set: async (updates) => {
      if (store.refuseWrites) return null;
      store.setState((s) => ({ ...s, defaults: { ...s.defaults, ...updates } }));
      return store.getState().defaults as any;
    },
  };
  // Fix (final review): SpecialistsSection's "Open folder" button reads
  // shell.openPath's resolved value as an error message whenever it's truthy —
  // correct against the real Electron API, which resolves '' on success and an
  // error string on failure (see that component's own comment). With no `shell`
  // entry here at all, the call used to fall through to the catch-all proxy,
  // which resolves every unknown member to `[]` — and `[]` is truthy, so
  // clicking "Open folder" in the workbench always showed an error box with no
  // text. openPath has nothing to do in a browser tab (there is no OS file
  // manager to hand off to), so '' — the real success value — is the honest
  // stand-in. Other shell.* members called from renderer code (openExternal,
  // openChangelog, showItemInFolder) discard their return value at every call
  // site, so the same truthy-[] bug never surfaces for them; left on the
  // catch-all rather than hand-written for no behavioural gain.
  const shell: Ns<'shell'> = {
    openPath: async () => '',
    // WHY nothing opens (small-fixes-1): this used to call window.open, so a practice screen
    // that pressed "Continue in GitHub" (settings/development/bug-report#browser) opened a real
    // github.com sign-in page in the screenshot browser — it took the front of the window, hid
    // the app's tab, and the next screens hung (shoot --check, 2026-10-07; the engine now also
    // closes such pages). The practice app must never reach the internet on its own: the URL is
    // remembered on `window.__workbenchOpenedUrls` for a test or a curious reader, and a line
    // in the console says what would have opened.
    openExternal: async (url: string) => {
      const w = globalThis as unknown as { __workbenchOpenedUrls?: string[] };
      (w.__workbenchOpenedUrls ??= []).push(url);
      console.info(`[workbench] would open ${url} (the practice app opens no outside pages)`);
    },
  };
  // MUST be hand-written, and this is the sharpest example of why the []
  // catch-all default is a compromise rather than a solution: App.tsx:458 does
  // `resolve(!!(state && state.currentStep !== 'COMPLETE'))`. A stubbed `[]` is
  // truthy and `[].currentStep` is undefined, so the app concluded it WAS a
  // first run and routed to the onboarding wizard — which then crashed on
  // `prerequisites.some(...)`. Any channel that gates app-level routing has to
  // return a real shape; the catch-all can only ever be right about SHAPE, not
  // MEANING. Shape from shared/first-run-types.ts.
  // `?firstRun=<STEP>` renders the onboarding wizard at that step (e.g.
  // DETECT_PREREQUISITES, INSTALL_PREREQUISITES, AUTHENTICATE,
  // LAUNCH_WIZARD). WHY: the wizard is the first thing a new user
  // sees and, until 2026-08-25, the only surface no review rig could reach —
  // the mock always answered COMPLETE, so App routed straight past it.
  const firstRunStep = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('firstRun')) || 'COMPLETE';
  // `?guide=tour` stands in for "the wizard just finished on this install":
  // it owes the tour and arms tips, exactly what App's first-run hand-off
  // writes. `?guide=tips` arms tips alone and forgets which were read, so a
  // trigger fires again. (The real app sets these flags from FirstRunView's
  // hand-off; the workbench routes past the wizard, so nothing else would.)
  // `?guide=tip:<id>` fires that one tip a moment after boot, so a tip can be
  // photographed without walking to its real moment.
  // With no flag the tour debt is CLEARED: the workbench routes past the wizard,
  // so the only way the flag exists here is a previous `?guide=tour` load in
  // the same browser profile, and a review shot taken after one came back with
  // the tour over the surface it meant to photograph (2026-09-10).
  const guideFlag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('guide') : null;
  // `?layout=default|floating|float` seeds the user's own Layout choice (Settings → Appearance: Framed, Floating bars,
  // Minimalist) before the app boots, so one theme can be photographed in each layout (phone-page-surface review, 2026-12-14).
  // With no flag the choice is cleared, as the guide flag above is, so a shot never inherits the last one.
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
    } catch { /* the workbench can live without it */ }
  }
  // First-run local models (2026-09-14). `?claudeInstall=installing` puts Claude
  // Code's on-demand install on the sign-in card (S-1); `?localFit=tight` is a
  // computer too small to run a model well (Q-6); `?localDownload=downloading|stopped`
  // is the band above the message box (Q-4/Q-7). Sizes and names are fixtures.
  const firstRunParams = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const localFitTight = firstRunParams.get('localFit') === 'tight';
  const localDownloadPin = firstRunParams.get('localDownload');
  // `?prereqs=installing|done` puts a new user's setup checklist on screen —
  // Git installing, or Git done at the sign-in step. Node.js and Claude Code
  // are skipped rows, as the real setup leaves them for anyone not already
  // signed in to Claude Code (Destin, 2026-10-02). Without it the checklist is
  // empty, so no review shot showed what setup installs.
  const prereqsPin = firstRunParams.get('prereqs');
  // `?prereqs=failed` (first-run deck R-2): Git's download stopped, with the raw
  // message a failed download really produces, so "Show details" has something real.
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
    // The suggestion is one of the curated cards (the same two `models.curated`
    // serves), so setup can show it with the Local models row — round 3 review
    // B-3/B-4 asked for that row and its warning styling, not a new card.
    localSetup: async () => ({
      suggested: localFitTight
        ? { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.' }
        : { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google — sees images.' },
    }),
    connectLocalApp: async () => ({ ok: true }),
    localDownload: async () => (localDownloadPin === 'downloading'
      ? { state: 'downloading', modelLabel: 'Qwen3.5 9B', percent: 42, minutesLeft: 6 }
      : localDownloadPin === 'stopped'
        ? { state: 'stopped', modelLabel: 'Qwen3.5 9B', percent: 42, minutesLeft: null }
        : null),
    resumeLocalDownload: async () => true,
    getState: async () => ({
      currentStep: firstRunStep,
      prerequisites: setupChecklist?.prerequisites ?? (firstRunParams.get('claudeInstall') === 'installing'
        ? [{ name: 'claude', displayName: 'Claude Code', status: 'installing' }]
        : []),
      overallProgress: setupChecklist?.overallProgress ?? 100,
      // Card #236: `?online=0` on the sign-in step = a sign-in button pressed with no internet.
      ...(firstRunStep === 'AUTHENTICATE' && firstRunParams.get('online') === '0' ? { lastError: 'No internet connection. Connect, then try again.', lastErrorOffline: true } : {}),
      ...(prereqsPin === 'failed' ? { lastError: 'Error: HTTP 503 downloading https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.1/PortableGit-2.56.0-64-bit.7z.exe' } : {}),
      statusMessage: '',
      // `?authMode=chatgpt|oauth|apikey` pins the sign-in screen's in-flight
      // state (design 2026-09-04: the ChatGPT round-trip has its own waiting copy).
      authMode: (typeof location !== 'undefined' && new URLSearchParams(location.search).get('authMode')) || 'none',
      // `?claudeStage=ready|download`: the iPhone box's first-start progress on the installing card (42% downloaded).
      ...(firstRunParams.get('claudeStage') === 'ready' ? { claudeInstall: { stage: 'ready' } }
        : firstRunParams.get('claudeStage') === 'download' ? { claudeInstall: { stage: 'download', ratio: 0.42, mb: 119 } }
        : firstRunParams.get('claudeStage') === 'tools' ? { claudeInstall: { stage: 'tools', toolsDone: 14, toolsTotal: 38 } } : {}),
      authComplete: true,
    }),
  };
  // The buddy floater. Every one of these mirrors preload.ts, including the
  // three Linux/KDE helper calls — those had no real backend while the popup was
  // being designed and came off MOCK_ONLY on 2026-09-04 when it landed
  // (docs/archive/design/2026-09-04-linux-buddy-helper/). The fakes below stay so
  // the workbench can still show every state without a KDE desktop.
  //
  // ?buddyHelper= picks which desktop the workbench is pretending to be. All
  // FOUR rows of design §4's table are reachable, because the two that were
  // missing are the two a Linux session cannot easily be put into by hand:
  //
  //   installed       KDE Wayland, helper in place — the buddy can be dragged (default)
  //   available       KDE Wayland, helper not added yet — the consent path
  //   none            Wayland, but a desktop the helper cannot work on — the
  //                   "Not yet supported on this desktop" row
  //   not-needed      Windows/macOS/Linux X11 — the app moves its own windows,
  //                   so NO helper UI appears at all and the switch is the plain
  //                   one it has always been
  //   not-needed-installed
  //                   the same, except a helper is still sitting in KDE's
  //                   settings from a previous Wayland login — Remove helper is
  //                   the only helper control shown
  const buddyHelperMode = (typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('buddyHelper')) || 'installed';
  // `needed` is the fact that decides whether ANY helper UI exists (design §4).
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
    // Mirrors main's refusal (design §5): a desktop that NEEDS a helper and does
    // not have one says no rather than putting a buddy on screen that cannot be
    // dragged. The sentence is main's own (ipc-handlers.ts buddyShowRefusal), so
    // the workbench shows the words a real user would read, not invented ones.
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
    // WHY (buddy rebuild, 2026-10-25): the buddy CHAT window's own calls, so `?view=buddy-chat` can draw the
    // shipping chat against the workbench's conversations. The buddy views the first session unless told otherwise;
    // subscribing is a no-op because the workbench's chat is seeded in place, never streamed per window.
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
    // needed = the app cannot move its own windows here, so a helper is required
    // at all; supported = a helper could work on this desktop (KDE 6 Wayland);
    // installed = the helper package is loaded in the compositor. `installed` is
    // reported truthfully even when nothing is needed — that is what keeps the
    // Remove helper button reachable after a Wayland user logs into X11.
    helperStatus: async () => ({
      needed: buddyHelperNeeded,
      supported: buddyHelperSupported,
      installed: buddyHelperInstalled,
    }),
    // Real one writes the package into ~/.local/share/kwin/scripts,
    // enables it and asks KWin to reconfigure. Fails on a non-KDE desktop.
    installHelper: async () => {
      if (!buddyHelperSupported) return { ok: false as const };
      buddyHelperInstalled = true;
      return { ok: true as const };
    },
    // The user-owned undo (decide-uninstall#D-1). The real one runs
    // design §6's order — unload the script, disable it, ask KWin to reconfigure,
    // then delete the package — and the buddy is switched off after it, because
    // without the helper there is no buddy to move.
    removeHelper: async () => {
      // Gated on INSTALLED, not on supported — the real remove() just unloads
      // whatever is there. Gating on `supported` would make Remove helper fail
      // in exactly the state it exists for: a helper left behind on a desktop
      // that no longer supports (or needs) one.
      if (!buddyHelperInstalled) return { ok: false as const };
      buddyHelperInstalled = false;
      return { ok: true as const };
    },
  };
  // The app's own update flow (UpdatePanel). Only reachable with ?update=available — without
  // it no pill renders. WHY hand-written: the catch-all's `[]` from getCachedDownload is
  // TRUTHY, so the panel jumped straight to "Launch Installer" and never downloaded.
  // WHY scripted installer output: show the real panel's waiting/activity/failure
  // states without ever asking for privileges or modifying an installed app.
  const updateInstall = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('updateInstall') : null;
  const updateInstallListeners = new Set<(event: UpdateInstallProgressEvent) => void>();
  // `?autoInstall=off` (#183): the switch already off, for the popup's off wording.
  let autoInstall = typeof location === 'undefined' || new URLSearchParams(location.search).get('autoInstall') !== 'off';
  const update = {
    onInstallProgress: (handler: (event: UpdateInstallProgressEvent) => void) => {
      updateInstallListeners.add(handler);
      return () => { updateInstallListeners.delete(handler); };
    },
    // ?update=ready* (#183) is 1.3.2 → 1.4.0, so its notes must be 1.4.0's (UX review 1, U1:
    // a 1.3.0 note under a 1.4.0 button read as three different versions).
    changelog: async () => updateStatusSwitch()?.downloaded ? ({
      markdown: '## 1.4.0\n\n- Updates download by themselves and install when you quit.\n- Clearer messages when a reply fails.\n\n## 1.3.2\n\n- Fixes for the file viewer.',
      entries: [
        { version: '1.4.0', date: '2026-10-29', body: '- Updates download by themselves and install when you quit.\n- Clearer messages when a reply fails.' },
        { version: '1.3.2', date: '2026-10-20', body: '- Fixes for the file viewer.' },
      ],
      fromCache: false,
    }) : ({
      // WHY the real file's top lines (title, intro, empty [Unreleased]): the no-update view once
      // drew them at the top of the notes (Destin, 2026-11-22); keeping them here shows that they
      // stay hidden.
      markdown: '# Changelog\n\nAll notable changes to YouCoded are documented in this file.\n\n## [Unreleased]\n\n## [1.3.4] — 2026-11-19\n\nA rebuilt buddy, a much smoother app, Office Home and faster local models.\n\n## [1.3.3] — 2026-11-02\n\n- Fixes for the file viewer.\n\n## [1.3.0] — 2026-09-11\n\n- Clearer messages when something goes wrong.',
      entries: [
        { version: '1.3.4', date: '2026-11-19', body: 'A rebuilt buddy, a much smoother app, Office Home and faster local models.' },
        { version: '1.3.3', date: '2026-11-02', body: '- Fixes for the file viewer.' },
        { version: '1.3.0', date: '2026-09-11', body: '- Clearer messages when something goes wrong.' },
      ],
      fromCache: false,
    }),
    getCachedDownload: async () => updateInstall ? { filePath: '/tmp/youcoded-1.3.0.pacman', version: '1.3.0' } : null,
    // The About → Updates toggle reads this on mount. `effective: false` is the
    // ordinary case (a release build that never chose), so the workbench shows
    // the row in the state most people see.
    getBetaChannel: async () => ({ betaChannel: null, effective: false }),
    setBetaChannel: async (enabled: boolean) => ({ betaChannel: enabled, effective: enabled }),
    // Automatic updates (#183). On unless turned off, like the real default will be.
    // WHY the {supported:true, ...} shape: the real channel answers it (supported:false hides the row).
    getAutoInstall: async () => ({ supported: true as const, enabled: autoInstall }),
    setAutoInstall: async (enabled: boolean) => { autoInstall = enabled; return { supported: true as const, enabled }; },
    // With sessions open, the restart asks through the close-window prompt and resolves with
    // whether it went ahead; with none, it goes ahead at once. Parked after "yes": a browser
    // tab cannot restart, and a stable "Restarting YouCoded…" is the state to review.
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
    download: async () => ({ jobId: 'wb-update-1', filePath: '/home/destin/Downloads/YouCoded-1.3.0.AppImage' }),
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
