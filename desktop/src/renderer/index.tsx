// Workbench-only clock (no-op elsewhere). Must stay the FIRST import: modules evaluate in
// order, so everything below reads the shifted clock.
import './dev/workbench/clock-shim';
// Must precede component imports: sets window.__PLATFORM__ for module-level
// isAndroid()/isRemoteMode() reads.
import './platform';
import { isAndroidAppPage, isAppleTouch, phoneOs } from './android-page';
import { installLongPressMenus } from './ios-long-press';
import { ownsSelection } from './touch-press';
import { createRoot } from 'react-dom/client';
import './styles/globals.css';
import App from './App';
import { RemoteGate } from './remote-gate';
import { defaultThemeFor, guessThemeDefault } from '../shared/theme-default';
import { installChipCopy } from './components/context-menu/chip-copy';
import { chooseTearOffModel } from './session-drag-model';
import { watchForStuckDrags } from './stuck-drag';

// Perf lab mark (read by scripts/perf-lab). Imports are hoisted, so this is the END of
// bundle evaluation, not the start.
performance.mark('yc:modules-evaluated');

// Copying a file chip copies its full path. Installed here so every window behaves alike.
installChipCopy();

// iOS sends no contextmenu on press-and-hold (ios-long-press.ts).
if (isAppleTouch()) installLongPressMenus();
if (ownsSelection()) document.documentElement.dataset.ownSelection = '';
// globals.css keys its iPhone-only rules on this.
if (phoneOs() === 'ios') document.documentElement.dataset.phoneOs = 'ios';

// The iPhone app's `python` worker loader; the script exists only there.
if (phoneOs() === 'ios') {
  const script = document.createElement('script');
  script.src = 'pyodide/python-page.js';
  document.head.appendChild(script);
}

// A review-deck live pane is cross-origin, so its theme comes in the URL. Seed it BEFORE the
// anti-FOUC read below (same key as theme-context's) or the pane flashes the previous theme.
// Scoped to this exact address so ?theme= never affects real theming.
const __liveQuery = new URLSearchParams(location.search);
const __liveTheme = __liveQuery.get('theme');
// A deck's real-app pane has no view=live but must obey its theme too.
if (__liveTheme && __liveQuery.get('mode') === 'workbench' && __liveQuery.get('child') === '1'
    && (__liveQuery.get('view') === 'live' || __liveQuery.has('scenario'))) {
  try { localStorage.setItem('youcoded-theme', __liveTheme); } catch { /* private mode */ }
}

// Apply the theme before React mounts (no flash). Matches what ThemeProvider picks when none
// was chosen (shared/theme-default.ts).
const storedTheme = localStorage.getItem('youcoded-theme')
  || defaultThemeFor(guessThemeDefault(localStorage), !!window.matchMedia?.('(prefers-color-scheme: dark)').matches);
document.documentElement.setAttribute('data-theme', storedTheme);

// Mark buddy windows on <html> SYNCHRONOUSLY: otherwise the first frame paints with the
// theme's dark color-scheme and leaves a dark square around the mascot on a transparent
// window. On <html> so buddy.css needs no :has() (ordering bugs with color-scheme).
const __buddyMode = new URLSearchParams(location.search).get('mode');
if (__buddyMode === 'buddy-mascot' || __buddyMode === 'buddy-chat' || __buddyMode === 'buddy-bar') {
  document.documentElement.setAttribute('data-mode', __buddyMode);
}

// Mirror visibility onto <html> so CSS keyframe loops can pause (mascot.css).
const syncDocHidden = () => {
  document.documentElement.setAttribute(
    'data-doc-hidden',
    document.visibilityState === 'visible' ? '0' : '1',
  );
};
document.addEventListener('visibilitychange', syncDocHidden);
syncDocHidden();

// macOS traffic lights need header padding, except in fullscreen.
if (navigator.platform === 'MacIntel' || navigator.platform === 'MacPPC') {
  document.body.classList.add('mac-titlebar-inset');
  const claude = window.claude;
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
const isElectron = !!window.claude;
// Loads from file://: always auto-connects, never a password screen.
const isAndroid = isAndroidAppPage();

// __PLATFORM__ is already set by platform.ts for electron/android;
// browser/remote path leaves it undefined until remote-shim auth:ok fills it in.

if (chooseTearOffModel(window.claude?.platformFacts) === 'html-drag') {
  watchForStuckDrags(() => window.claude?.detach?.releaseStuckDrag?.());
}

/**
* Electron has its bridge already; every other page connects through the shim, and
* RemoteGate owns what shows until then (remote-gate.tsx).
*/
function Root() {
  if (isElectron) return <App />;
  return <RemoteGate isAndroid={isAndroid} loadShim={() => import('./remote-shim')} renderApp={() => <App />} />;
}

// Workbench boot; DEV is `false` in production, so this branch is never emitted. Renders
// <App/>, not <Root/> (whose `isElectron` is read at module eval, before the async mock
// installs), and is not routed through App.tsx, which WorkbenchFrame renders.
const __mount = createRoot(document.getElementById('root')!);
// Photo-only build flag (vite.config.ts `define`); see shoot-mode.tsx.
declare const __SHOOT__: boolean;
// @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
// Site mode: the landing page's live demo is this workbench built with VITE_WORKBENCH=1.
// Other production builds tree-shake the branch.
if ((import.meta.env.DEV || import.meta.env.VITE_WORKBENCH === '1') && __buddyMode === 'workbench') {
  // `child=1` is the app inside WorkbenchFrame's iframe (a real narrow viewport); the outer
  // document is the toolbar.
  const isChild = new URLSearchParams(location.search).get('child') === '1';
  // Developer practice pages exist ONLY in the dev workbench and the `shoot` build, never the
  // public site build: both flags are literal false there, so the chunks are left out.
  // Guard: tests/shoot-build-guard.test.ts.
  // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
  const __devPages = import.meta.env.DEV || (typeof __SHOOT__ !== 'undefined' && __SHOOT__);
  import('./dev/workbench/install-mock').then(async ({ installMock }) => {
    // Both documents: the parent frame would otherwise fall through to Root's login path.
    installMock();
    // The site build has no toolbar page: any address opens the demo.
    if (isChild || !__devPages) {
      // Tool gallery: replaces <App/>, inside a real ThemeProvider.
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
        // Comparison view. ChatProvider because a candidate may use a chat component (ToolCard).
        if (__view === 'compare') {
          const [{ CompareView }, { ThemeProvider }, { ChatProvider }] = await Promise.all([
            import('./dev/workbench/CompareView'),
            import('./state/theme-context'),
            import('./state/chat-context'),
          ]);
          __mount.render(<ThemeProvider><ChatProvider><CompareView /></ChatProvider></ThemeProvider>);
          return;
        }
        // ONE compare candidate alone (a review deck's live pane); no ?surface lists them all.
        if (__view === 'live') {
          // EscCloseProvider: popup candidates use the central Escape stack.
          const [{ LiveCandidate }, { ThemeProvider }, { ChatProvider }, { EscCloseProvider }] = await Promise.all([
            import('./dev/workbench/LiveCandidate'),
            import('./state/theme-context'),
            import('./state/chat-context'),
            import('./hooks/use-esc-close'),
          ]);
          __mount.render(<ThemeProvider><ChatProvider><EscCloseProvider><LiveCandidate /></EscCloseProvider></ChatProvider></ThemeProvider>);
          return;
        }
        // Buddy screens at their real size for review (dev/workbench/mockups/Buddy*.tsx).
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
        // Photo-only build: the driver that opens named screens. Absent from every other build.
        if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) {
          const [{ installScreenDriver }, { SCREENS }, { default: IconSheet }, { default: PillSheet }, { default: OpenTasksPractice }, { default: GatePractice }, { default: ToastPractice }, { default: ShareDesignsR3 }, { default: ShareDesignsR4 }, { default: ShareDesignsR5 }, { default: ToolsPractice }, { default: OverlaysPractice }, { default: BuddyPractice }] = await Promise.all([
            import('./shoot-mode'),
            import('./dev/workbench/screens'),
            // Practice sheets that exist only in the photo-only build (dev/icons, dev/pills,
            // dev/open-tasks, dev/gate, dev/toast).
            import('./dev/workbench/IconSheet'),
            import('./dev/workbench/PillSheet'),
            import('./dev/workbench/OpenTasksPractice'),
            import('./dev/workbench/GatePractice'),
            import('./dev/workbench/ToastPractice'),
            // And the pages-sharing round 3 design drawings (`pages/*/r3-*`): drawn options, never in the real app.
            import('./components/pages/sharing/ShareDesignsR3'),
            // And round 4 (where shared pages appear in the marketplace, a plugin's page, the notes line).
            import('./components/pages/sharing/ShareDesignsR4'),
            // And round 5 (saving a file without GitHub, a newer file of a page you have).
            import('./components/pages/sharing/ShareDesignsR5'),
            // And the tool-card gallery, one section per screen (`dev/tools#…`).
            import('./dev/workbench/ToolsPractice'),
            // And app overlays, toasts and chat cards no practice session reaches (`dev/overlay#…`).
            import('./dev/workbench/OverlaysPractice'),
            // And the buddy's own windows, framed at their real size (`dev/buddy#…`).
            import('./dev/workbench/BuddyPractice'),
          ]);
          installScreenDriver(SCREENS);
          __mount.render(<><App /><IconSheet /><PillSheet /><OpenTasksPractice /><GatePractice /><ToastPractice /><ShareDesignsR3 /><ShareDesignsR4 /><ShareDesignsR5 /><ToolsPractice /><OverlaysPractice /><BuddyPractice /></>);
          return;
        }
      }
      // App is already imported above.
      __mount.render(<App />);
      return;
    }
    const { WorkbenchFrame } = await import('./dev/workbench/WorkbenchFrame');
    __mount.render(<WorkbenchFrame />);
  });
} else {
  // Perf lab: last mark before the root render.
  performance.mark('yc:root-render');
  __mount.render(<Root />);
}
