// carried-start.ts — apply the permission mode a chat brought with it (mesh/carried-mode.ts) to the way it starts on THIS device. The caps live in chooseStartMode; this only reads the device's own facts and fills the start options in.
// WHY a file of its own: ipc-handlers.ts is already huge, and the rules here (what the device allows) deserve a test with fakes.
import { chooseStartMode, type Carried } from './mesh/carried-mode';

export interface CarriedStartDeps {
  /** Has this device turned on Skip permissions as a standing choice (the Settings default)? Only then may a chat arrive in bypass. */
  bypassAllowed(): Promise<boolean>;
  /** An assistant chat only: has the person chosen Full auto on this device at least once? */
  fullAutoAllowed(): boolean;
  /** The mode a new Claude Code chat starts in here (the badge's name), for this folder. */
  claudeDefault(cwd: string | undefined): string;
  /** An assistant chat's remembered mode lives in a per-device file read at resume: set it (a mode) or forget the old one (null). */
  setNativeMode(sessionId: string, mode: string | null): Promise<void>;
  log(what: string, fields?: Record<string, unknown>): void;
}
export interface StartOpts { provider?: string; resumeSessionId?: string; cwd?: string; skipPermissions?: boolean; startMode?: string }

/**
 * Returns the start options with the carried mode applied. `skipPermissions: true` already means bypass (the person's own choice for this start): nothing is carried over it.
 * "bypass" is carried by the existing Skip-permissions switch, and only when `bypassAllowed`; every other Claude Code mode is named to Claude Code (`startMode`).
 */
export async function applyCarriedMode<T extends StartOpts>(opts: T, carried: Carried | null, d: CarriedStartDeps): Promise<T> {
  if (opts.provider === 'shell' || opts.skipPermissions) return opts;
  const native = opts.provider === 'native';
  const choice = chooseStartMode({ kind: native ? 'native' : 'claude', carried, bypassAllowed: native ? false : await d.bypassAllowed(), fullAutoAllowed: native ? d.fullAutoAllowed() : false, deviceDefault: native ? null : d.claudeDefault(opts.cwd) });
  d.log('carried-mode', { kind: native ? 'native' : 'claude', mode: choice.mode, why: choice.why, sealed: carried?.sealed ?? null });
  if (native) {
    // WHY forgotten (not left) when nothing is carried: an assistant chat that lived on this device before has an OLD remembered mode here, which could be looser than the chat's mode now. A chat that has just moved in starts from the mode it came with, or from the preset's own default.
    if (opts.resumeSessionId) await d.setNativeMode(opts.resumeSessionId, choice.mode);
    return opts;
  }
  if (!choice.mode) return opts;
  return choice.mode === 'bypass' ? { ...opts, skipPermissions: true } : { ...opts, startMode: choice.mode };
}
