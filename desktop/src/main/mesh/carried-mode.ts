// carried-mode.ts — which permission mode a chat starts in on a device that has just taken it over. PURE.
//
// WHY (Destin, 2026-12-18: "keep its permission settings", with the reviewer's rule that an older, looser stored value must never silently loosen a chat):
//   * the device handing the chat over writes the mode the chat had AT THAT MOMENT, named by the head it was sealed at (`sealedMode`, `<lines>:<mode>`);
//   * the device taking it over uses that value only when it took the chat over at exactly that head (`pickCarried`), so a value from an earlier move can never apply;
//   * with nothing sealed (the old device was off) it may use the latest mode that was recorded, but only if that is no looser than what a new chat on THIS device starts in;
//   * a mode that needs a device-level opt-in this device never gave (Skip permissions = "bypass") is never switched on by a chat arriving: the device's own default is used.
// `null` as an answer always means "start the way this device starts a chat" (the safe direction).
import type { SettingValue } from './control/settings';

type StartKind = 'claude' | 'native';
export interface Carried { mode: string; sealed: boolean }

const CLAUDE_ORDER: readonly string[] = ['plan', 'normal', 'auto-accept', 'auto', 'bypass'];   // strictest first (plan only reads; bypass asks nothing)
const NATIVE_ORDER: readonly string[] = ['ask', 'auto-edit', 'full-auto'];
export const isClaudeMode = (m: string): boolean => CLAUDE_ORDER.includes(m);
export const isNativeMode = (m: string): boolean => NATIVE_ORDER.includes(m);
/** Higher = looser. -1: not a mode of that kind. */
const looseness = (kind: StartKind, m: string): number => (kind === 'claude' ? CLAUDE_ORDER : NATIVE_ORDER).indexOf(m);

/** The seal a takeover was made at: the lease it belongs to (the old holder's host entry, hex) and the head. */
export interface SealRef { lease: string; lines: number }
/**
 * The value to carry out of a chat's settings: the one sealed for THIS seal (same lease and same head), else the latest recorded one.
 * WHY the lease and not only the head (2026-12-19, review): A seals at head N in bypass, B takes the chat without knowing its mode, then moves it to C at the same head N; keyed by head alone C would read A's bypass.
 * B's own seal (a different lease) says `none` when it could not tell, and `none` means "no mode": the chat starts the way the device starts any chat.
 */
export function pickCarried(settings: Readonly<Record<string, SettingValue>>, seal: SealRef | null): Carried | null {
  const sealed = settings.sealedMode;
  if (seal !== null && typeof sealed === 'string') {
    const m = /^([0-9a-f]{16}):(\d+):(.+)$/.exec(sealed);
    if (m && m[1] === seal.lease.slice(0, 16) && Number(m[2]) === seal.lines) return m[3] === 'none' ? null : { mode: m[3], sealed: true };
  }
  return typeof settings.permissionMode === 'string' ? { mode: settings.permissionMode, sealed: false } : null;
}

export interface StartChoice {
  kind: StartKind;
  carried: Carried | null;
  /** This device has turned on Skip permissions as a standing choice (Claude Code chats: the only way "bypass" may start here). */
  bypassAllowed: boolean;
  /** An assistant chat only: the person has chosen Full auto on this device at least once (it has a first-time warning, like Skip permissions). */
  fullAutoAllowed?: boolean;
  /** The mode a new chat starts in on this device (the badge's name). For an assistant chat: not needed (see below). */
  deviceDefault: string | null;
}
/**
 * The mode to start in, or null for "this device's own way". `why` is for the log and the report.
 * An assistant chat's own default depends on its preset, which is not known here, so there only the strictest mode ("ask") is ever carried when nothing was sealed:
 * it can never be looser than any default. A sealed one is carried as it was (no assistant mode needs an opt-in).
 */
export function chooseStartMode(c: StartChoice): { mode: string | null; why: 'none' | 'carried' | 'needs-opt-in' | 'looser-than-default' | 'unknown-mode' } {
  const m = c.carried?.mode;
  if (!m) return { mode: null, why: 'none' };
  if (looseness(c.kind, m) < 0) return { mode: null, why: 'unknown-mode' };
  if (c.kind === 'claude' && m === 'bypass' && !c.bypassAllowed) return { mode: null, why: 'needs-opt-in' };
  // WHY the same cap for Full auto (2026-12-19, review): it has its own first-time warning, so a device where it was never chosen must not have it switched on by a chat arriving
  if (c.kind === 'native' && m === 'full-auto' && c.fullAutoAllowed !== true) return { mode: null, why: 'needs-opt-in' };
  if (c.carried!.sealed) return { mode: m, why: 'carried' };
  if (c.kind === 'native') return m === 'ask' ? { mode: m, why: 'carried' } : { mode: null, why: 'looser-than-default' };
  const def = c.deviceDefault ? looseness('claude', c.deviceDefault) : -1;
  return def >= 0 && looseness('claude', m) <= def ? { mode: m, why: 'carried' } : { mode: null, why: 'looser-than-default' };
}
