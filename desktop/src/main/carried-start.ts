// carried-start.ts — the ONE place that decides which permission mode a reopened chat starts in, and applies it to the way it starts.
// WHY (Destin, 2026-12-21: "yes always reopen with same permissions settings"): every resume (Resume list, Welcome back, buddy, phone, a move) comes back in the mode the chat last had, Skip permissions included. No caps (2026-12-19), no notice, no prompt.
// WHY a file of its own: ipc-handlers.ts is already huge, and the rules here (what the device allows) deserve a test with fakes.
import { chooseStartMode, type Carried } from './mesh/carried-mode';

export interface CarriedStartDeps {
  /** An assistant chat's remembered mode lives in a per-device file read at resume: set it (a mode) or forget the old one (null). */
  setNativeMode(sessionId: string, mode: string | null): Promise<void>;
  log(what: string, fields?: Record<string, unknown>): void;
}
export interface ResumeStartOpts { provider?: string; resumeSessionId?: string; cwd?: string; skipPermissions?: boolean; skipPermissionsChosen?: boolean; startMode?: string }

/** Where a chat's last mode can be read, newest authority first. Each is asked only if the ones before had nothing. */
export interface ResumeModeSources {
  /** A chat just taken over from another device (mesh/carried-mode.ts), once. */
  takeover(): Promise<Carried | null>;
  /** The chat's control log (`permissionMode`). Nothing with the Mesh off. */
  recorded(): Promise<string | null>;
  /** The last mode in the chat's own transcript (Claude Code chats only). */
  transcript(): Promise<string | null>;
}

export async function resolveResumeMode<T extends ResumeStartOpts>(opts: T, from: ResumeModeSources, d: CarriedStartDeps): Promise<T> {
  if (opts.provider === 'shell' || !opts.resumeSessionId) return opts;
  // WHY asked first and always: a takeover's value is used once, so it must be used up by this start even when the person's own choice wins below.
  let carried = await from.takeover();
  if (!carried) {
    // WHY the first source that says anything wins, even something unknown: walking on to an older record could land on a looser mode.
    const mode = (await from.recorded()) || (opts.provider === 'native' ? null : await from.transcript());
    if (mode) carried = { mode, sealed: false };
  }
  // WHY nothing found changes nothing: the start stays the caller's (the device's default; Welcome back's own remembered switch; an assistant chat's saved mode on this device).
  return carried ? applyCarriedMode(opts, carried, d) : opts;
}

/**
 * Returns the start options with the carried mode applied. `skipPermissionsChosen` marks a Skip permissions switch the person set for THIS resume: it wins. A value that is only a default never overrides the chat's mode.
 * "bypass" is carried by the existing Skip-permissions switch (the very option a new Skip-permissions chat starts with); every other Claude Code mode is named to Claude Code (`startMode`).
 */
export async function applyCarriedMode<T extends ResumeStartOpts>(opts: T, carried: Carried | null, d: CarriedStartDeps): Promise<T> {
  if (opts.provider === 'shell' || (opts.skipPermissionsChosen && opts.skipPermissions)) return opts;
  const native = opts.provider === 'native';
  const choice = chooseStartMode({ kind: native ? 'native' : 'claude', carried });
  d.log('carried-mode', { kind: native ? 'native' : 'claude', mode: choice.mode, why: choice.why, sealed: carried?.sealed ?? null });
  if (native) {
    // WHY forgotten (not left) when nothing is carried: an assistant chat that lived on this device before has an OLD remembered mode here, which could be looser than the chat's mode now. A chat that has just moved in starts from the mode it came with, or from the preset's own default.
    if (opts.resumeSessionId) await d.setNativeMode(opts.resumeSessionId, choice.mode);
    return opts;
  }
  if (!choice.mode) return opts;
  // WHY a chat in bypass with the switch turned OFF by the person starts the device's own way, without skipping.
  if (choice.mode === 'bypass') return { ...opts, skipPermissions: !opts.skipPermissionsChosen };
  // WHY skipPermissions cleared: a default "on" (buddy, Welcome back) would outrank the chat's stricter mode at launch.
  return { ...opts, skipPermissions: false, startMode: choice.mode };
}
