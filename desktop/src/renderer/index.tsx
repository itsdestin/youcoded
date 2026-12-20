// Workbench-only clock (a no-op everywhere else). Must stay the FIRST import: modules evaluate in order, so
// everything below reads the shifted clock. See dev/workbench/clock-shim.ts.
import './dev/workbench/clock-shim';
// Must run before any component import — sets window.__PLATFORM__ synchronously
// so module-level isAndroid()/isRemoteMode() reads in imported files see the
// right value. See platform.ts (the startup block) for why.
import './platform';
import React from 'react';
import { isAndroidAppPage, phoneOs } from './android-page';
import { installLongPressMenus } from './ios-long-press';
import { createRoot } from 'react-dom/client';
import './styles/globals.css';
import App from './App';
import { RemoteGate } from './remote-gate';
import { defaultThemeFor, guessThemeDefault } from '../shared/theme-default';
import { installChipCopy } from './components/context-menu/chip-copy';

// Perf lab startup mark (read over CDP by youcoded-dev/scripts/perf-lab). Free.
// WHY the name says "modules-evaluated" and not "start": ESM hoists EVERY import
// declaration in this file above every statement in the module body, so by the
// time this line runs, React, react-dom, globals.css, App.tsx and the whole
// component graph above have already finished evaluating. This mark is the END
// of bundle evaluation, not the start of it — it is written below the imports so
// the source reads the way it actually executes. The window it used to hide
// (page navigation -> here) is recovered by the rig for free as
// `modulesEvaluated - documentStart`, using performance.timeOrigin.
performance.mark('yc:modules-evaluated');

// Ctrl/Cmd+C over a file chip copies its full path, not the name it shows
// (chip-copy.ts). Once, at the document, so every window this file boots —
// main, buddy, a torn-off chat, a phone — behaves the same.
installChipCopy();

// An iPhone never sends the event the app's right-click menus wait for; a press-and-hold makes it (ios-long-press.ts).
if (phoneOs() === 'ios') installLongPressMenus();
// The stylesheet's iPhone-only rules key on this (what may be selected by a press-and-hold: globals.css).
if (phoneOs() === 'ios') document.documentElement.dataset.phoneOs = 'ios';

// The iPhone's `python` runs in a worker of this page (ios/runtime/python/): load the small script that starts one.
// It sits beside the page in the iPhone app only, so nothing is asked for anywhere else.
if (phoneOs() === 'ios') {
  const script = document.createElement('script');
  script.src = 'pyodide/python-page.js';
  document.head.appendChild(script);
}

// A live-candidate pane (?mode=workbench&child=1&view=live) is addressed purely by URL: the
// review deck embeds it from another origin and so cannot reach this origin's localStorage to
// set a theme. Seeding the stored value HERE — above the anti-FOUC read below, which IS the
// first paint, and which reads the same key ThemeProvider's initialiser reads
// (state/theme-context.tsx: STORAGE_KEY / activeSlug) — is what makes a pane arrive already
// wearing its theme instead of flashing the previous one on every step of a review.
//
// WHY not teach the theme system to read ?theme=: that file is the app's real theming on every
// surface, and the remote web UI has real URLs, so a query-string override there would reach
// far outside this dev-only tool. Scoped to this exact three-parameter address instead.
// (The write persists on this origin, so the last theme a pane used becomes the default for a
// plain ?mode=workbench tab on the same port. Dev-only, and the deck always passes a theme.)
const __liveQuery = new URLSearchParams(location.search);
const __liveTheme = __liveQuery.get('theme');
// A deck's real-app pane ({"app": …}) carries theme + scenario but no view=live — it
// must obey its theme too, or it wears whatever theme that browser last stored for
// this port (2026-09-26: Destin's panes stayed on a broken Meadow Mist after the deck
// was pinned to Midnight).
if (__liveTheme && __liveQuery.get('mode') === 'workbench' && __liveQuery.get('child') === '1'
    && (__liveQuery.get('view') === 'live' || __liveQuery.has('scenario'))) {
  try { localStorage.setItem('youcoded-theme', __liveTheme); } catch { /* private mode */ }
}

// Apply theme before React mounts to prevent FOUC (flash of unstyled content)
// The first paint matches what ThemeProvider will pick when no theme was ever chosen: the
// YouCoded pair (by the computer's light/dark setting) on a new install, Midnight on an
// install that was in use before it (final review F1 — shared/theme-default.ts).
const storedTheme = localStorage.getItem('youcoded-theme')
  || defaultThemeFor(guessThemeDefault(localStorage), !!window.matchMedia?.('(prefers-color-scheme: dark)').matches);
document.documentElement.setAttribute('data-theme', storedTheme);

// Mark buddy windows on <html> SYNCHRONOUSLY (before first paint) so the
// buddy.css transparency overrides (color-scheme: normal, bg transparent)
// take effect immediately. If we waited for BuddyMascotApp's useEffect to
// set data-mode on body, the browser would paint the first frame using the
// theme's color-scheme: dark (Midnight/Dark) and a dark rectangle would
// flash — and on Electron's transparent:true window that dark canvas
// persists as a visible dark square around the mascot until the effect runs.
// Setting on <html> also means the selector doesn't need :has(), which has
// had subtle ordering bugs with color-scheme in some Chromium versions.
const __buddyMode = new URLSearchParams(location.search).get('mode');
if (__buddyMode === 'buddy-mascot' || __buddyMode === 'buddy-chat' || __buddyMode === 'buddy-bar') {
  document.documentElement.setAttribute('data-mode', __buddyMode);
}

// Mirror document visibility onto <html> so CSS keyframe loops can pause. JS
// drivers gate themselves on visibilitychange directly; CSS animations have no
// equivalent hook, so they key off this attribute (see mascot.css).
const syncDocHidden = () => {
  document.documentElement.setAttribute(
    'data-doc-hidden',
    document.visibilityState === 'visible' ? '0' : '1',
  );
};
document.addEventListener('visibilitychange', syncDocHidden);
syncDocHidden();

// macOS traffic lights need left padding on the header bar.
// In fullscreen the traffic lights disappear, so we remove the inset.
if (navigator.platform === 'MacIntel' || navigator.platform === 'MacPPC') {
  document.body.classList.add('mac-titlebar-inset');
  const claude = (window as any).claude;
  if (claude?.window?.onFullscreenChanged) {
    claude.window.onFullscreenChanged((isFullscreen: boolean) => {
      if (isFullscreen) {
        document.body.classList.remove('mac-titlebar-inset');
      } else {
        document.body.classList.add('mac-titlebar-inset');
      }
    });
  }
}

// Capture before any shim can modify window.claude
const isElectron = !!(window as any).claude;
// Android WebView loads from file:// — always auto-connects, never needs a password screen
const isAndroid = isAndroidAppPage();

// __PLATFORM__ is already set by platform.ts for electron/android;
// browser/remote path leaves it undefined until remote-shim auth:ok fills it in.

/**
 * Electron has its bridge already. Every other page reaches its computer (or the Android
 * app's own runtime) through the shim, and RemoteGate owns what shows until it connects —
 * including when the password box is shown at all (remote-gate.tsx says why).
 */
function Root() {
  if (isElectron) return <App />;
  return <RemoteGate isAndroid={isAndroid} loadShim={() => import('./remote-shim')} renderApp={() => <App />} />;
}

// Workbench boot. `import.meta.env.DEV` is statically replaced with `false` in
// production, so Vite drops this whole branch and never emits the chunk.
//
// WHY it renders <App/> and not <Root/>: Root exists only to own remote
// connection state, and its `isElectron` (line 112) is a module-eval-time
// const — an async mock install lands too late for it, so going through Root
// would mean converting that const to a function and updating its six readers
// in a file every launch goes through. The workbench has no connection state;
// skipping Root costs nothing and touches no production boot code.
//
// It also does NOT route through App.tsx: WorkbenchFrame renders <App/>, so an
// App-side route would recurse and need a `workbenchChild` prop threaded
// through App purely to break it. `?mode=workbench` matches none of App's
// existing buddyMode branches, so <App/> falls through to the main app.
const __mount = createRoot(document.getElementById('root')!);
// Photo-only build flag (vite.config.ts `define`); see shoot-mode.tsx.
declare const __SHOOT__: boolean;
// @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
// Site mode: the landing page embeds the workbench as a live demo, built with
// `npm run build:site` (VITE_WORKBENCH=1). Any other production build still
// tree-shakes this whole branch — VITE_WORKBENCH is unset, so the condition is
// statically false and the workbench chunks never ship in the app.
if ((import.meta.env.DEV || import.meta.env.VITE_WORKBENCH === '1') && __buddyMode === 'workbench') {
  // `child=1` is the iframe the workbench frame hosts (see WorkbenchFrame.tsx
  // for why it is an iframe): it renders the app itself, at the iframe's own
  // viewport width, so useNarrowViewport() sees a real narrow viewport. The
  // outer document renders the toolbar frame around it.
  const isChild = new URLSearchParams(location.search).get('child') === '1';
  // WHY (Destin, review deck Q-9, 2026-11-14: "block them from the website"): the landing page's demo is this same build with
  // VITE_WORKBENCH=1, so every developer practice page below used to be reachable from a web address there. They now exist ONLY in
  // the dev workbench (import.meta.env.DEV) and the photo-only `shoot` build (__SHOOT__). In the site build both are literal
  // `false`, so each guarded branch folds away and its chunk is never emitted — left OUT of the bundle, not hidden at run time.
  // The demo itself (`?mode=workbench&child=1&scenario=site`) is unaffected. Guard: tests/shoot-build-guard.test.ts.
  // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
  const __devPages = import.meta.env.DEV || (typeof __SHOOT__ !== 'undefined' && __SHOOT__);
  import('./dev/workbench/install-mock').then(async ({ installMock }) => {
    // The mock installs in BOTH documents: the child needs it to run the app,
    // and the parent frame would otherwise fall through to Root's login path if
    // anything there ever reads the bridge.
    installMock();
    // WHY: design-guide review (2026-09-24) compares whole screens under
    // alternative style systems. `?proposal=<name>` (or VITE_STYLE_PROPOSAL for
    // a whole screenshot sweep) layers dev/workbench/proposals/<name>.css over
    // the real renderer. Workbench-only: this branch never ships in the app.
    const __proposal = !__devPages ? undefined : new URLSearchParams(location.search).get('proposal')
      // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
      ?? (import.meta.env.VITE_STYLE_PROPOSAL as string | undefined);
    if (__proposal) {
      // @ts-ignore TS1343 — import.meta.glob is a Vite build-time transform
      const sheets: Record<string, () => Promise<unknown>> = import.meta.glob('./dev/workbench/proposals/*.css', { query: '?inline', import: 'default' });
      // Comma-separated so decided choices stack under the one being compared
      // (e.g. `shape-round,cards-raised`): later names win within the layer.
      const css: string[] = [];
      const sheetLoaders = new Map(Object.entries(sheets));
      for (const name of __proposal.split(',').map((n) => n.trim()).filter(Boolean)) {
        // WHY a Map lookup (CodeQL js/unvalidated-dynamic-method-call, PR #756): `name` comes from the address bar, so a
        // plain object lookup could reach an inherited member such as `constructor` and call it. A Map holds only the real
        // sheets (an own-property check on the object was not enough for the scanner).
        const load = sheetLoaders.get(`./dev/workbench/proposals/${name}.css`);
        if (typeof load === 'function') css.push((await load()) as string);
        else console.error(`[workbench] no style proposal named ${name}`);
      }
      if (css.length) {
        const style = document.createElement('style');
        style.dataset.proposal = __proposal;
        style.textContent = css.join('\n');
        // First in <head> so `@layer proposal` is the earliest layer and its
        // !important rules outrank the app's layered !important utilities.
        document.head.prepend(style);
      }
    }
    // In the site build there is no toolbar page either: any address opens the demo app itself.
    if (isChild || !__devPages) {
      // The tool gallery is a separate surface, not part of the app shell, so it
      // renders in place of <App/> rather than inside it. It DOES get a real
      // ThemeProvider — the ?mode=tool-sandbox route it replaces rendered
      // outside the provider tree and so was never themed.
      if (__devPages) {
        const __view = new URLSearchParams(location.search).get('view');
        if (__view === 'tools') {
          const [{ ToolGallery }, { ThemeProvider }] = await Promise.all([
            import('./dev/workbench/ToolGallery'),
            import('./state/theme-context'),
          ]);
          __mount.render(<ThemeProvider><ToolGallery /></ThemeProvider>);
          return;
        }
        // Comparison view — same deal as the tool gallery: its own surface, not
        // part of the app shell, so it replaces <App/> rather than mounting
        // inside it. ChatProvider rides along because a candidate may isolate a
        // chat-side component (ToolCard calls useChatDispatch and would crash
        // outside it); it costs nothing for candidates that don't.
        if (__view === 'compare') {
          const [{ CompareView }, { ThemeProvider }, { ChatProvider }] = await Promise.all([
            import('./dev/workbench/CompareView'),
            import('./state/theme-context'),
            import('./state/chat-context'),
          ]);
          __mount.render(<ThemeProvider><ChatProvider><CompareView /></ChatProvider></ThemeProvider>);
          return;
        }
        // ONE candidate from the compare registry, alone and chrome-free — what a review
        // deck embeds as a live pane (?view=live&surface=…&round=…&candidate=…), and with no
        // ?surface an index of every candidate there is. Both providers for the same reason
        // view=compare documents: a candidate may borrow a real chat component and would
        // crash outside ChatProvider.
        if (__view === 'live') {
          // WHY: real popup candidates use the app's centralized Escape stack;
          // without its provider the hook soft-fails and a live pane falsely
          // reports that Escape cannot dismiss either popup.
          const [{ LiveCandidate }, { ThemeProvider }, { ChatProvider }, { EscCloseProvider }] = await Promise.all([
            import('./dev/workbench/LiveCandidate'),
            import('./state/theme-context'),
            import('./state/chat-context'),
            import('./hooks/use-esc-close'),
          ]);
          __mount.render(<ThemeProvider><ChatProvider><EscCloseProvider><LiveCandidate /></EscCloseProvider></ChatProvider></ThemeProvider>);
          return;
        }
        // Attachment-chip page (dev/workbench/mockups/AttachmentChips.tsx) — the
        // two unpicked mock-ups (A, B) beside the SHIPPING card (C, the real
        // AttachmentChip) over the same sample files, so the page can't drift
        // from the composer. Own surface like the two above; ThemeProvider so it
        // reads correctly in all six themes, no ChatProvider because nothing in
        // it touches chat state.
        if (__view === 'attachments') {
          const [{ AttachmentChipsMockup }, { ThemeProvider }] = await Promise.all([
            import('./dev/workbench/mockups/AttachmentChips'),
            import('./state/theme-context'),
          ]);
          __mount.render(<ThemeProvider><AttachmentChipsMockup /></ThemeProvider>);
          return;
        }
        // Card #182 review: the 20-second strip with and without the draft line (dev/workbench/mockups/UnreachableStripDemo.tsx).
        if (__view === 'unreachable-strip') {
          const [{ UnreachableStripDemo }, { ThemeProvider }] = await Promise.all([
            import('./dev/workbench/mockups/UnreachableStripDemo'),
            import('./state/theme-context'),
          ]);
          __mount.render(<ThemeProvider><UnreachableStripDemo /></ThemeProvider>);
          return;
        }
        // Session status-pill page (dev/workbench/mockups/SessionStatusPills.tsx)
        // — the five states of the All Sessions menu's pill and what each means,
        // rendering the shipping pill so the words cannot drift from the menu.
        if (__view === 'session-pills') {
          const [{ SessionStatusPillsMockup }, { ThemeProvider }] = await Promise.all([
            import('./dev/workbench/mockups/SessionStatusPills'),
            import('./state/theme-context'),
          ]);
          __mount.render(<ThemeProvider><SessionStatusPillsMockup /></ThemeProvider>);
          return;
        }
        // The buddy floater's empty screen (dev/workbench/mockups/BuddySessionScreens.tsx)
        // — its New session form and Resume list at the floater's real 320x480, so
        // both panes can be operated in every theme without launching a dev
        // Electron instance. ThemeProvider so the themes are the real ones; no
        // ChatProvider because nothing on that screen touches chat state.
        // The buddy's chat window with a conversation in it (dev/workbench/mockups/BuddyChatScreen.tsx) — the buddy
        // rebuild's review screen. It brings its own providers, as the real buddy window does.
        // The whole buddy group on a desktop (dev/workbench/mockups/BuddyGroupScreen.tsx) — where its actions live.
        if (__view === 'buddy-group') {
          const [{ BuddyGroupScreen }, { ThemeProvider }] = await Promise.all([
            import('./dev/workbench/mockups/BuddyGroupScreen'),
            import('./state/theme-context'),
          ]);
          __mount.render(<ThemeProvider><BuddyGroupScreen /></ThemeProvider>);
          return;
        }
        if (__view === 'buddy-chat') {
          const { BuddyChatScreen } = await import('./dev/workbench/mockups/BuddyChatScreen');
          __mount.render(<BuddyChatScreen />);
          return;
        }
        if (__view === 'buddy-session') {
          const [{ BuddySessionScreensMockup }, { ThemeProvider }] = await Promise.all([
            import('./dev/workbench/mockups/BuddySessionScreens'),
            import('./state/theme-context'),
          ]);
          __mount.render(<ThemeProvider><BuddySessionScreensMockup /></ThemeProvider>);
          return;
        }
        // Photo-only build (`shoot`): install the driver that opens named screens
        // directly. `__SHOOT__` is false in every other build, so this import and the
        // screen list never ship in the app or the landing page's demo.
        if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) {
          const [{ installScreenDriver }, { SCREENS }, { default: IconSheet }, { default: PillSheet }, { default: OpenTasksPractice }, { default: GatePractice }, { default: ToastPractice }, { default: ToolsPractice }, { default: OverlaysPractice }, { default: BuddyPractice }] = await Promise.all([
            import('./shoot-mode'),
            import('./dev/workbench/screens'),
            // The icon sheet (`dev/icons`) sits beside the app only in the photo-only build.
            import('./dev/workbench/IconSheet'),
            // So does the status-tag sheet (`dev/pills`, submit-ticket-5 tint check).
            import('./dev/workbench/PillSheet'),
            // And the Open tasks popup over practice tasks (`dev/open-tasks`, submit-ticket-5).
            import('./dev/workbench/OpenTasksPractice'),
            // And the phone's start-up screens and two new notices (`dev/gate`, `dev/toast`; phone-reliability deck).
            import('./dev/workbench/GatePractice'),
            import('./dev/workbench/ToastPractice'),
            // And the tool-card gallery, one section per screen (`dev/tools#…`).
            import('./dev/workbench/ToolsPractice'),
            // And app overlays, toasts and chat cards no practice session reaches (`dev/overlay#…`).
            import('./dev/workbench/OverlaysPractice'),
            // And the buddy's own windows, framed at their real size (`dev/buddy#…`).
            import('./dev/workbench/BuddyPractice'),
          ]);
          installScreenDriver(SCREENS);
          __mount.render(<><App /><IconSheet /><PillSheet /><OpenTasksPractice /><GatePractice /><ToastPractice /><ToolsPractice /><OverlaysPractice /><BuddyPractice /></>);
          return;
        }
      }
      // App is already statically imported above (Root renders it).
      __mount.render(<App />);
      return;
    }
    const { WorkbenchFrame } = await import('./dev/workbench/WorkbenchFrame');
    __mount.render(<WorkbenchFrame />);
  });
} else {
  // Perf lab: last renderer-side mark before the root component tree renders.
  performance.mark('yc:root-render');
  __mount.render(<Root />);
}
