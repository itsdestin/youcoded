// Dev-only: installs a fake window.claude so the real renderer boots with no Electron or remote server.

import { setEarlySetup } from '../../components/first-run/early-setup';
import { setPhoneBackend } from '../../phone-backend';
import { markTerminalLayout } from '../../device';
import { createStore } from './mock-store';
import { createMockShim } from './mock-shim';
import { SCENARIO_IDS, type ScenarioId } from './scenarios';
// Fake PartyKit socket so Connect Four works offline (fake-party.ts).
import { FakePartySocket, isWorkbenchFakeParty } from './fake-party';
import { __setPartySocketFactory } from '../../game/party-client';
import type { WidgetId } from '../../state/status-widgets';
import { installWorkerApiMock } from './fixtures/marketplace/worker-api-mock';
import { setConnectionMode } from '../../platform';

/** ?scenario= survives reload; an unknown value falls back to 'default' rather than blanking the app. */
function currentScenario(): ScenarioId {
  if (typeof location === 'undefined') return 'default';
  const raw = new URLSearchParams(location.search).get('scenario');
  return (SCENARIO_IDS as readonly string[]).includes(raw ?? '')
    ? (raw as ScenarioId)
    : 'default';
}

// The `statusbar-*` scenarios turn on every WidgetId, opt-in ones included. Duration and Active Ratio are
// on for native too: their render gate hides them there, which is the contrast to show.
// 
// The key is StatusBar.tsx's unexported STORAGE_KEY.
const STATUSBAR_WIDGETS_KEY = 'youcoded-statusbar-widgets';
const STATUSBAR_REVIEW_WIDGET_IDS: readonly WidgetId[] = [
  'usage-5h', 'usage-7d', 'context', 'git-branch', 'sync-warnings', 'theme', 'version',
  'session-cost', 'tokens-in', 'tokens-out', 'cache-stats', 'code-changes', 'session-time',
  'cache-hit-rate', 'active-ratio', 'output-speed', 'announcement', 'open-tasks',
];

/** Rewritten on every load of a `statusbar-*` scenario so the sheet is reproducible. */
function presetStatusBarWidgets(scenario: ScenarioId): void {
  if (!scenario.startsWith('statusbar-')) return;
  try {
    localStorage.setItem(STATUSBAR_WIDGETS_KEY, JSON.stringify(STATUSBAR_REVIEW_WIDGET_IDS));
  } catch { /* private mode */ }
}

/** Installs the mock bridge; no-op when a real one is present, so it never shadows preload or the shim. */
/** The workbench renders the DESKTOP app, so set __PLATFORM__ and data-platform: platform.ts reads
 *  window.claude at import, before this mock exists, and every `html[data-platform="electron"]` rule in
 *  globals.css would silently do nothing. */
function declarePlatform(): void {
  const w = window as any;
  // `?platform=android` is the phone half of the sync row; film it narrow (390), since import-time consts
  // (HeaderBar's toggleOnLeft) still see 'electron'. 'desktop' is what a mouse laptop's browser is told.
  // (`typeof location` guard: a test runs this in Node.)
  const wantPlatform = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('platform') : null;
  if (!w.__PLATFORM__ && (wantPlatform === 'android' || wantPlatform === 'desktop')) w.__PLATFORM__ = wantPlatform;
  // `?connection=remote` renders a phone browser paired to a desktop: platform 'browser', mode 'remote'.
  // Film it narrow (390), the only width a phone browser has.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('connection') === 'remote') {
    if (!w.__PLATFORM__) w.__PLATFORM__ = 'browser';
    setConnectionMode('remote');
  }
  if (!w.__PLATFORM__) w.__PLATFORM__ = 'electron';
  if (typeof document !== 'undefined' && !document.documentElement.dataset.platform) {
    document.documentElement.dataset.platform = w.__PLATFORM__;
  }
  // device.ts labelled the terminal layout at load, before a device was chosen; re-label as remote-shim
  // does after its handshake.
  markTerminalLayout();
}

/** `?phoneBackend=starting|full|failed`: the Android app's setup before its assistant is up. 'starting' has a choice pressed. */
function presetPhoneBackend(): void {
  const pin = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('phoneBackend');
  if (!pin) return;
  setEarlySetup({ waiting: true });
  if (pin === 'starting') setEarlySetup({ pressed: 'claude' });
  setPhoneBackend(pin === 'starting' ? { state: 'starting', percent: 62 }
    : { state: 'failed', outOfSpace: pin === 'full', detail: 'Error: Cannot find module ./headless-app.js' });
}

export function installMock(): void {
  if ((window as any).claude) return;
  declarePlatform();
  const scenario = currentScenario();
  presetStatusBarWidgets(scenario);
  const store = createStore(scenario);
  // Read by the toolbar to reseed without the app's providers.
  (window as any).__workbenchStore = store;
  (window as any).claude = createMockShim(store);
  presetPhoneBackend();
  // Fake socket only with `?signedIn=1`. `?autoplay=0` keeps it, so the lobby's Challenge button lands on
  // Jake rather than a real room.
  if (isWorkbenchFakeParty()) {
    __setPartySocketFactory(FakePartySocket);
  }
  // Fake the Worker's plain fetches too, or the workbench talks to production.
  installWorkerApiMock();
}
