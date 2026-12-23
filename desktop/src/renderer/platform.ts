// The ONE place the renderer learns what screen it is on. Two kinds of question:
//  - "Can this screen DO x?" is a CAPABILITY: getCapabilities().x, decided by the host.
//  - "Does it LOOK or FEEL different?" is the device: isAndroid()/getPlatform(), device.ts.
//    isRemoteMode() is the connection mode (affects when state arrives, not what is possible).
import { useEffect, useState } from 'react';
import { useOnRemoteReconnect } from './hooks/useOnRemoteReconnect';
import { isAndroidAppPage } from './android-page';
import { REMOTE_SCREEN_CAPABILITIES, normalizeCapabilities, type Capabilities } from '../shared/capabilities';

// Startup: set __PLATFORM__ before any component module evaluates (index.tsx imports this
// first). Android's handshake arrives too late for module-level isAndroid() reads. A browser
// stays undefined until remote-shim's auth:ok.
if (typeof window !== 'undefined' && !(window as any).__PLATFORM__) {
  // window.claude BEFORE location.protocol: packaged Electron also loads from file://.
  if (window.claude) {
    (window as any).__PLATFORM__ = 'electron';
  } else if (typeof location !== 'undefined' && isAndroidAppPage()) {
    (window as any).__PLATFORM__ = 'android';
  }
}
// Mirrored onto <html data-platform> for CSS. Guarded: tests partly fake `document`.
if (typeof document !== 'undefined' && document.documentElement?.dataset && typeof window !== 'undefined' && (window as any).__PLATFORM__) {
  document.documentElement.dataset.platform = (window as any).__PLATFORM__;
}

// ─── What kind of device this is (look and feel) ─────────────────────────────

export type Platform = 'electron' | 'android' | 'browser'

export function getPlatform(): Platform {
  // Read at module load by HeaderBar; node tests have no window.
  if (typeof window === 'undefined') return 'electron'
  return (window as any).__PLATFORM__ || 'electron'
}

export function isAndroid(): boolean {
  return getPlatform() === 'android'
}

/** "phone" only when the Android app runs its own backend; else "computer". Call-time. */
export function deviceNoun(): 'phone' | 'computer' {
  return getPlatform() === 'android' && _connectionMode === 'local' ? 'phone' : 'computer'
}

/** The Platform a page adopts after auth:ok:
*  - the Android app's page always stays 'android' (its own backend or a paired computer);
*  - a touch-first browser is 'browser'; a mouse-first one takes the host's, default 'browser';
*  - `preserve` (Android reconnecting) keeps what it has. */
export function platformAfterHandshake(input: {
  current: string | undefined
  inAndroidApp: boolean
  preserve: boolean
  touchFirst: boolean
  hostPlatform?: string
}): string | undefined {
  if (input.inAndroidApp && input.current === 'android') return 'android'
  if (input.preserve) return input.current
  return input.touchFirst ? 'browser' : (input.hostPlatform || 'browser')
}

// ─── What this screen can do (capabilities) ──────────────────────────────────

/** As the host said it; read on every call, since it changes when Android switches runtime.
*  Conservative until heard. */
export function getCapabilities(): Capabilities {
  if (typeof window === 'undefined') return REMOTE_SCREEN_CAPABILITIES;
  const raw = window.claude?.capabilities;
  // Normalizing keeps a partial object safe to index.
  return raw ? normalizeCapabilities(raw) : REMOTE_SCREEN_CAPABILITIES;
}

// ─── Connection mode (local native vs remote desktop) ───────────────────────

export type ConnectionMode = 'local' | 'remote'

let _connectionMode: ConnectionMode = 'local';
let _connectionModeListeners: ((mode: ConnectionMode) => void)[] = [];

export function isRemoteMode(): boolean {
  return _connectionMode === 'remote';
}

export function setConnectionMode(mode: ConnectionMode): void {
  if (_connectionMode === mode) return;
  _connectionMode = mode;
  _connectionModeListeners.forEach(cb => cb(mode));
}

export function onConnectionModeChange(cb: (mode: ConnectionMode) => void): () => void {
  _connectionModeListeners.push(cb);
  return () => {
    _connectionModeListeners = _connectionModeListeners.filter(l => l !== cb);
  };
}

// The OS (for help text), cached; useCurrentPlatform() returns null on first render.

export type OsPlatform = 'darwin' | 'win32' | 'linux' | 'android';

let cachedOs: OsPlatform | null = null;
let inflightOs: Promise<OsPlatform> | null = null;

async function fetchOsPlatform(): Promise<OsPlatform> {
  if (cachedOs) return cachedOs;
  if (inflightOs) return inflightOs;
  const w = window as any;
  if (!w.claude?.getPlatform) {
    // Older shims: detect Android by file: protocol.
    const fallback: OsPlatform = isAndroidAppPage() ? 'android' : 'linux';
    cachedOs = fallback;
    return fallback;
  }
  const promise: Promise<OsPlatform> = w.claude.getPlatform().then((p: OsPlatform) => {
    cachedOs = p;
    inflightOs = null;
    return p;
  }, (err: unknown) => {
    // Do not keep a rejected promise for the page's life.
    inflightOs = null;
    throw err;
  });
  inflightOs = promise;
  return promise;
}

export function useCurrentPlatform(): OsPlatform | null {
  const [platform, setPlatform] = useState<OsPlatform | null>(cachedOs);
  useEffect(() => {
    if (cachedOs) { setPlatform(cachedOs); return; }
    let active = true;
    fetchOsPlatform().then((p) => { if (active) setPlatform(p); }).catch(() => { /* unknown until a retry */ });
    return () => { active = false; };
  }, []);
  // Still unknown after a reconnect: ask again.
  useOnRemoteReconnect(() => {
    if (cachedOs) return;
    fetchOsPlatform().then(setPlatform).catch(() => { /* still unknown */ });
  });
  return platform;
}
