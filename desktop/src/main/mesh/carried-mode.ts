// carried-mode.ts — which permission mode a chat starts in on a device that has just taken it over. PURE.
//
// WHY (Destin, 2026-12-18: "keep its permission settings", with the reviewer's rule that an older, looser stored value must never silently loosen a chat):
//   * the device handing the chat over names the mode the chat had AT THAT MOMENT in the hand-over entry, so it belongs to that move and no other;
//   * with no hand-over (the old device was off) the latest mode recorded for the chat is used;
//   * the chat then starts in that mode exactly as a new chat started in it on this device would (no caps: Destin, 2026-12-19).
// `null` as an answer always means "start the way this device starts a chat" (the safe direction).
import { UNREADABLE, type SettingValue } from './control/settings';

type StartKind = 'claude' | 'native';
export interface Carried { mode: string; sealed: boolean }

export const CLAUDE_ORDER: readonly string[] = ['plan', 'normal', 'auto-accept', 'auto', 'bypass'];   // strictest first (plan only reads; bypass asks nothing)
export const NATIVE_ORDER: readonly string[] = ['ask', 'auto-edit', 'full-auto'];
export const isClaudeMode = (m: string): boolean => CLAUDE_ORDER.includes(m);
export const isNativeMode = (m: string): boolean => NATIVE_ORDER.includes(m);

/**
 * The value to carry: the mode the hand-over itself named, else the latest recorded one.
 * WHY `none` is returned as a value, not as "nothing": it is not a mode (chooseStartMode refuses it), and saying "nothing" would send a reopened chat on to older records (carried-start.ts).
 */
export function pickCarried(settings: Readonly<Record<string, SettingValue>>, handed: string | null): Carried | null {
  if (handed !== null) return { mode: handed, sealed: true };
  return typeof settings.permissionMode === 'string' ? { mode: settings.permissionMode, sealed: false } : null;
}

/** The strictest ordinary mode of a kind of chat: it asks before anything. What an unreadable recorded choice becomes. */
export const askEverything = (kind: StartKind): string => (kind === 'claude' ? 'normal' : 'ask');
export const readableMode = (kind: StartKind, mode: string): string => (mode === UNREADABLE ? askEverything(kind) : mode);
export interface StartChoice { kind: StartKind; carried: Carried | null }
/**
 * The mode to start in, or null for "this device's own way". `why` is for the log and the report.
 * WHY no caps (Destin, 2026-12-19): the permission mode is a setting of the CHAT, and a moved chat starts in its own mode exactly as a new chat started in that mode on this device would.
 * A paired device is already fully trusted (a watcher can type into and approve prompts of a chat hosted elsewhere), so holding back "bypass" or "full-auto" protected nothing. What stays is
 * protection against a STALE value (pickCarried: the hand-over's own mode, `none`), and a value that is not a mode of this kind of chat at all.
 */
export function chooseStartMode(c: StartChoice): { mode: string | null; why: 'none' | 'carried' | 'unknown-mode' } {
  const m = c.carried && readableMode(c.kind, c.carried.mode);
  if (!m) return { mode: null, why: 'none' };
  return (c.kind === 'claude' ? CLAUDE_ORDER : NATIVE_ORDER).includes(m) ? { mode: m, why: 'carried' } : { mode: null, why: 'unknown-mode' };
}
