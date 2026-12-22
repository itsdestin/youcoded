// carried-mode.ts — which permission mode a chat starts in on a device that has just taken it over. PURE.
//
// WHY (Destin, 2026-12-18: "keep its permission settings", with the reviewer's rule that an older, looser stored value must never silently loosen a chat):
//   * the device handing the chat over writes the mode the chat had AT THAT MOMENT, named by the head it was sealed at (`sealedMode`, `<lines>:<mode>`);
//   * the device taking it over uses that value only when it took the chat over at exactly that head (`pickCarried`), so a value from an earlier move can never apply;
//   * with nothing sealed (the old device was off) it uses the latest mode that was recorded for the chat;
//   * the chat then starts in that mode exactly as a new chat started in it on this device would (no caps: Destin, 2026-12-19).
// `null` as an answer always means "start the way this device starts a chat" (the safe direction).
import type { SettingValue } from './control/settings';

type StartKind = 'claude' | 'native';
export interface Carried { mode: string; sealed: boolean }

export const CLAUDE_ORDER: readonly string[] = ['plan', 'normal', 'auto-accept', 'auto', 'bypass'];   // strictest first (plan only reads; bypass asks nothing)
export const NATIVE_ORDER: readonly string[] = ['ask', 'auto-edit', 'full-auto'];
export const isClaudeMode = (m: string): boolean => CLAUDE_ORDER.includes(m);
export const isNativeMode = (m: string): boolean => NATIVE_ORDER.includes(m);

/** The seal a takeover was made at: the lease it belongs to (the old holder's host entry, hex) and the head. */
export interface SealRef { lease: string; lines: number }
/**
 * The value to carry out of a chat's settings: the one sealed for THIS seal (same lease and same head), else the latest recorded one.
 * WHY the lease and not only the head (2026-12-19, review): A seals at head N in bypass, B takes the chat without knowing its mode, then moves it to C at the same head N; keyed by head alone C would read A's bypass.
 * B's own seal (a different lease) says `none` when it could not tell, and `none` means "no mode": the chat starts the way the device starts any chat.
 * WHY `none` is returned as a value, not as "nothing": it is not a mode (chooseStartMode refuses it), and saying "nothing" would send a reopened chat on to older records (carried-start.ts).
 */
export function pickCarried(settings: Readonly<Record<string, SettingValue>>, seal: SealRef | null): Carried | null {
  const sealed = settings.sealedMode;
  if (seal !== null && typeof sealed === 'string') {
    const m = /^([0-9a-f]{16}):(\d+):(.+)$/.exec(sealed);
    if (m && m[1] === seal.lease.slice(0, 16) && Number(m[2]) === seal.lines) return { mode: m[3], sealed: true };
  }
  return typeof settings.permissionMode === 'string' ? { mode: settings.permissionMode, sealed: false } : null;
}

export interface StartChoice { kind: StartKind; carried: Carried | null }
/**
 * The mode to start in, or null for "this device's own way". `why` is for the log and the report.
 * WHY no caps (Destin, 2026-12-19): the permission mode is a setting of the CHAT, and a moved chat starts in its own mode exactly as a new chat started in that mode on this device would.
 * A paired device is already fully trusted (a watcher can type into and approve prompts of a chat hosted elsewhere), so holding back "bypass" or "full-auto" protected nothing. What stays is
 * protection against a STALE value (pickCarried: the seal's lease and head, `none`), and a value that is not a mode of this kind of chat at all.
 */
export function chooseStartMode(c: StartChoice): { mode: string | null; why: 'none' | 'carried' | 'unknown-mode' } {
  const m = c.carried?.mode;
  if (!m) return { mode: null, why: 'none' };
  return (c.kind === 'claude' ? CLAUDE_ORDER : NATIVE_ORDER).includes(m) ? { mode: m, why: 'carried' } : { mode: null, why: 'unknown-mode' };
}
