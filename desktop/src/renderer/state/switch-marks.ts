// How the page tells the hitch recorder (main/preload.ts "Switch marks") about session
// switches without touching window.claude: a DOM CustomEvent. The sandboxed preload shares
// the DOM but not the JS world, so the detail is a JSON string.
//   noteSwitchIntent  where the user asks to switch (the clock starts at the input event)
//   announceSwitch    once per active-session change
//   noteTerminalShown a terminal became visible; parked for announceSwitch in the same commit
//   announceNoSession the last session went away
// Guard: tests/switch-marks.test.ts.
import type { SessionProvider } from '../../shared/types';
export type SwitchCause = 'pill' | 'menu' | 'key' | 'drawer' | 'auto' | 'other';

/** An older input is not the cause of this switch. */
const INTENT_FRESH_MS = 5000;

let intent: { cause: SwitchCause; t: number } | null = null;
let seq = 0;
let parkedTerminal: { chars: number; whenParsed: (cb: () => void) => void } | null = null;

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** `ev.timeStamp` starts the clock. */
export function noteSwitchIntent(cause: SwitchCause, ev?: { timeStamp?: number } | null): void {
  const stamp = ev && typeof ev.timeStamp === 'number' && isFinite(ev.timeStamp) && ev.timeStamp > 0 ? ev.timeStamp : now();
  intent = { cause, t: stamp };
}

function emit(name: string, detail: Record<string, unknown>): void {
  try {
    if (typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
    document.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(detail) }));
  } catch { /* instrumentation never throws into the app */ }
}

export interface SwitchInfo {
  sessionId: string;
  /** False for a first selection: visited, but nobody waited on it. */
  record: boolean;
  viewMode: 'chat' | 'terminal';
  kind: 'claude' | 'native' | 'shell' | 'antigravity';
  streaming: boolean;
  sessionCount: number;
}

/** A switch so a new provider isn't silently reported as 'claude'. */
export function switchKindOf(provider: SessionProvider | undefined): SwitchInfo['kind'] {
  switch (provider) {
    case 'native': return 'native';
    case 'shell': return 'shell';
    case 'antigravity': return 'antigravity';
    case 'claude': case undefined: return 'claude'; // undefined = an old record with no provider field
  }
}

export function announceSwitch(i: SwitchInfo): void {
  const fresh = intent && now() - intent.t <= INTENT_FRESH_MS ? intent : null;
  intent = null; // consumed: a later switch with no input is "auto"
  const term = parkedTerminal;
  parkedTerminal = null;
  const q = ++seq;
  emit('yc:switch', {
    q, r: i.record ? 1 : 0, id: i.sessionId, vm: i.viewMode, k: i.kind, s: i.streaming ? 1 : 0, n: i.sessionCount,
    c: fresh ? fresh.cause : 'auto', ...(fresh ? { t: fresh.t } : {}),
    ...(i.viewMode === 'terminal' && term ? { dr: term.chars } : {}),
  });
  // xterm draws on canvas, so queue an empty write behind the backlog: its callback means
  // all of it was parsed.
  if (i.record && i.viewMode === 'terminal' && term) term.whenParsed(() => emit('yc:switch-term', { q }));
}

export function announceNoSession(): void {
  intent = null;
  emit('yc:switch-none', {});
}

/** `chars` = the hidden backlog written on show. */
export function noteTerminalShown(chars: number, whenParsed: (cb: () => void) => void): void {
  parkedTerminal = { chars: Math.max(0, Math.round(chars)), whenParsed };
  // A show with no switch (chat/terminal toggle) must leave nothing parked.
  const mine = parkedTerminal;
  queueMicrotask(() => { if (parkedTerminal === mine) parkedTerminal = null; });
}

export function resetSwitchMarks(): void { intent = null; parkedTerminal = null; seq = 0; }
