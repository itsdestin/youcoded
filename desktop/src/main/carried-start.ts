// carried-start.ts — the ONE place that decides which permission mode a reopened chat starts in, and applies it to the way it starts.
// WHY (Destin, 2026-12-21: "yes always reopen with same permissions settings"): every resume (Resume list, Welcome back, buddy, phone, a move) comes back in the mode the chat last had, Skip permissions included. No caps (2026-12-19), no notice, no prompt.
// One exception (Destin, 2026-12-26: "just disable if its off"): with Skip permissions switched off on THIS device, a reopened or moved chat starts without it.
// WHY a file of its own: ipc-handlers.ts is already huge, and the rules here (what the device allows) deserve a test with fakes.
import { chooseStartMode, CLAUDE_ORDER, NATIVE_ORDER, type Carried } from './mesh/carried-mode';
import { byKind, meshKindOf, travellingKind } from '../shared/mesh-chat-kind';

export interface CarriedStartDeps {
  /** An assistant chat's remembered mode lives in a per-device file read at resume: set it (a mode) or forget the old one (null). */
  setNativeMode(sessionId: string, mode: string | null): Promise<void>;
  log(what: string, fields?: Record<string, unknown>): void;
  /** This device's Skip permissions switch in Assistant settings. */
  skipAllowed(): Promise<boolean>;
}
/** The chats that travel between devices (mesh-chat-kind.ts). Shell tabs stay as the app alone would have them. */
export const sharesWithDevices = (provider: string | undefined): boolean => travellingKind(provider) !== null;
/** WHY not Antigravity: its mode is agy's own, kept in the chat's saved file, and agy restores it itself; the app's permission modes do not apply. */
export const carriesMode = (provider: string | undefined): boolean => {
  const kind = travellingKind(provider);
  return kind !== null && byKind(kind, { 'claude-code': true, native: true, antigravity: false });
};
const isAssistant = (provider: string | undefined): boolean => byKind(meshKindOf(provider), { 'claude-code': false, native: true, antigravity: false });
export interface ResumeStartOpts { provider?: string; resumeSessionId?: string; cwd?: string; skipPermissions?: boolean; skipPermissionsChosen?: boolean; startMode?: string; skipHeld?: true }

/** The control log's value and when it was written (the entry's signed time, ms). */
export interface RecordedMode { mode: string; at?: number }
/** The transcript's last mode, and the times it must lie between: written no earlier than `after`, no later than `before` (ms). */
export interface TranscriptMode { mode: string; after?: number; before?: number }

/** Where a chat's last mode can be read. */
export interface ResumeModeSources {
  /** A chat just taken over from another device (mesh/carried-mode.ts), once. */
  takeover(): Promise<Carried | null>;
  /** The chat's control log (`permissionMode`). Nothing with the Mesh off. */
  recorded(): Promise<RecordedMode | null>;
  /** The last mode in the chat's own transcript (Claude Code chats only). */
  transcript(): Promise<TranscriptMode | null>;
}

/**
 * WHY a margin (2026-12-21): the two times can come from two devices' clocks (the log entry is signed by whichever device wrote it; the transcript may have been written on another, and the Mesh's clock can lift a
 * later entry past real time). Times closer than this are not treated as ordered. Honest clocks synced over the internet differ by seconds, so two minutes is far more than they need.
 */
const CLOCK_MARGIN_MS = 2 * 60_000;

/** The control log's value and this device's own record of the chat's mode, as one: the later, or the stricter when the times are too close to order. */
export function newerRecord(native: boolean, log: RecordedMode | null, own: RecordedMode | null): RecordedMode | null {
  if (!log || !own) return log ?? own;
  // WHY the later time when they agree: that is when the chat was last known to be in this mode, and an older transcript must not outrank it
  if (log.mode === own.mode) return { mode: log.mode, at: Math.max(log.at ?? 0, own.at ?? 0) };
  const mode = newerMode(native, log, { mode: own.mode, after: own.at, before: own.at });
  return { mode, at: mode === own.mode ? own.at : log.at };
}

/** The newer of the two records, or when they cannot be ordered the stricter. An unknown name is `none`: not a mode, so the device's own default. */
function newerMode(native: boolean, log: RecordedMode, file: TranscriptMode): string {
  if (log.mode === file.mode) return log.mode;
  if (log.at !== undefined && file.after !== undefined && file.after > log.at + CLOCK_MARGIN_MS) return file.mode;
  if (log.at !== undefined && file.before !== undefined && file.before < log.at - CLOCK_MARGIN_MS) return log.mode;
  const order = native ? NATIVE_ORDER : CLAUDE_ORDER;
  const a = order.indexOf(log.mode); const b = order.indexOf(file.mode);
  return a < 0 || b < 0 ? 'none' : order[Math.min(a, b)];
}

/** The mode this chat last had, from the best record there is; null when nothing says. */
export async function lastChatMode(native: boolean, from: ResumeModeSources): Promise<Carried | null> {
  // WHY asked first and always: a takeover's value is used once, so it must be used up by this start even when the person's own choice wins later.
  const carried = await from.takeover();
  // WHY only a SEALED value ends the search: it was written at the moment of the hand-over. An unsealed one is just the control log, which is weighed against the transcript below.
  if (carried?.sealed) return carried;
  const log = await from.recorded();
  const file = native ? null : await from.transcript();
  const mode = log && file ? newerMode(native, log, file) : (log ?? file)?.mode;
  return mode ? { mode, sealed: false } : null;
}

/**
 * The start options of a reopened or moved chat, in the mode it last had. `skipHeld`: it had Skip permissions and this
 * device has the switch off, so it starts without; the caller must not record that start as the chat's own mode.
 */
export async function resolveResumeMode<T extends ResumeStartOpts>(opts: T, from: ResumeModeSources, d: CarriedStartDeps): Promise<T> {
  const resolved = await carriedStart(opts, from, d);
  if (!resolved.resumeSessionId || !resolved.skipPermissions || await d.skipAllowed()) return resolved;
  return { ...resolved, skipPermissions: false, skipHeld: true };
}

async function carriedStart<T extends ResumeStartOpts>(opts: T, from: ResumeModeSources, d: CarriedStartDeps): Promise<T> {
  if (!carriesMode(opts.provider) || !opts.resumeSessionId) return opts;
  const carried = await lastChatMode(isAssistant(opts.provider), from);
  // WHY nothing found changes nothing: the start stays the caller's (the device's default; Welcome back's own remembered switch; an assistant chat's saved mode on this device).
  return carried ? applyCarriedMode(opts, carried, d) : opts;
}

/**
 * Returns the start options with the carried mode applied. `skipPermissionsChosen` marks a Skip permissions switch the person set for THIS resume: it wins. A value that is only a default never overrides the chat's mode.
 * "bypass" is carried by the existing Skip-permissions switch (the very option a new Skip-permissions chat starts with); every other Claude Code mode is named to Claude Code (`startMode`).
 */
export async function applyCarriedMode<T extends ResumeStartOpts>(opts: T, carried: Carried | null, d: CarriedStartDeps): Promise<T> {
  if (!carriesMode(opts.provider) || (opts.skipPermissionsChosen && opts.skipPermissions)) return opts;
  const native = isAssistant(opts.provider);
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
