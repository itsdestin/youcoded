// chat-modes.ts — Fast mode and the effort level, remembered PER CHAT (like the model), in ~/.claude/youcoded-chat-modes.json.
//
// WHY (Destin, 2026-12-18): the two used to be one device-wide value, so a chip could show a setting the open chat did not have, and a chat that moved to another device
// came up on that device's value. Now each chat keeps its own; the device-wide file (ipc/modes.ts) stays as "the last choice made on this device", which a NEW chat starts from.
// Keyed by the chat's conversation id (the id the Resume list and the Mesh use), never by a window's tab id.
// The Mesh keeps these in step between devices as `effort` / `fast` setting entries (mesh-records-bridge.ts); a value that ARRIVED is written here with `apply`, which never announces (so nothing echoes back).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicWrite } from './atomic-write';
import { reportFailure } from './report-failure';
import { emitLocalRecordChange } from './conversations/record-changes';
import { REASONING_LEVELS } from '../shared/reasoning-types';

export interface ChatModes { effort?: string; fast?: boolean }
// WHY beside them (2026-12-21): the chat's last permission mode on THIS device, because Claude Code writes none to its transcript when it is killed. Not part of ChatModes: screens never see it here.
interface Entry extends ChatModes { mode?: string; modeAt?: number }
// Every level any assistant kind offers; Claude Code takes only LAUNCH_EFFORTS below.
export const EFFORT_VALUES: readonly string[] = ['auto', 'off', ...REASONING_LEVELS];
// Resolved per call (not at load): the home folder is a test's to redirect.
const file = () => path.join(os.homedir(), '.claude', 'youcoded-chat-modes.json');
// WHY a cap: every chat ever opened would otherwise stay in the file for good. The oldest entries go first; a chat that loses its entry simply starts from the device's last choice again.
const MAX_CHATS = 2000;

const clean = (m: unknown): ChatModes => {
  const o = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
  return { ...(typeof o.effort === 'string' && EFFORT_VALUES.includes(o.effort) ? { effort: o.effort } : {}), ...(typeof o.fast === 'boolean' ? { fast: o.fast } : {}) };
};

const cleanEntry = (m: unknown): Entry => {
  const o = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
  return { ...clean(m), ...(typeof o.mode === 'string' && typeof o.modeAt === 'number' ? { mode: o.mode, modeAt: o.modeAt } : {}) };
};

// One read-merge-write at a time (same reason as ipc/modes.ts: two quick saves must not erase each other).
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => { /* benign: only the queue's copy; the caller gets its own failure */ }); return next; };

async function readAll(): Promise<Record<string, Entry>> {
  try {
    const raw = JSON.parse(await fs.promises.readFile(file(), 'utf-8')) as { chats?: Record<string, unknown> };
    const out: Record<string, Entry> = {};
    for (const [id, v] of Object.entries(raw?.chats && typeof raw.chats === 'object' ? raw.chats : {})) out[id] = cleanEntry(v);
    return out;
  } catch { return {}; /* benign: no file yet (or an unreadable one): every chat starts from the device's last choice */ }
}

const deviceFile = () => path.join(os.homedir(), '.claude', 'youcoded-model-modes.json');
/** This device's last choice (ipc/modes.ts keeps it): what a chat that never set a value starts from. */
export async function deviceModes(): Promise<{ fast: boolean; effort: string }> {
  try { const m = JSON.parse(await fs.promises.readFile(deviceFile(), 'utf-8')) as { fast?: unknown; effort?: unknown }; return { fast: m.fast === true, effort: typeof m.effort === 'string' ? m.effort : 'auto' }; } catch { return { fast: false, effort: 'auto' }; /* benign: no file yet = the built-in defaults */ }
}

/** This chat's own values; a field the chat never set is absent. */
export async function chatModesOf(chatId: string): Promise<ChatModes> { return clean((await readAll())[chatId]); }
/** The permission mode this device last saw the chat in, and when. */
export async function lastModeOf(chatId: string): Promise<{ mode: string; at: number } | null> {
  const e = (await readAll())[chatId];
  return e?.mode !== undefined && e.modeAt !== undefined ? { mode: e.mode, at: e.modeAt } : null;
}
export async function rememberChatMode(chatId: string, mode: string, at = Date.now()): Promise<void> { await write(chatId, { mode, modeAt: at }); }

/** Save a change made on THIS device and tell the Mesh bridge (which writes it into the chat's settings). `chat` = the Mesh's id for the chat (`claude-code:<id>`), when it has one. */
export async function setChatModes(chatId: string, patch: ChatModes, meshChat?: string | null): Promise<void> {
  await write(chatId, patch);
  if (meshChat) emitLocalRecordChange({ kind: 'chat', chat: meshChat, fields: clean(patch) });
}
/** A value saved under a window's tab id before Claude Code reported the chat's own id (the first seconds of a new chat) moves to that id. */
export async function adoptChatModes(fromId: string, toId: string): Promise<void> {
  if (!fromId || !toId || fromId === toId) return;
  const own = (await readAll())[fromId]; if (!own || (own.effort === undefined && own.fast === undefined && own.mode === undefined)) return;
  await write(toId, own);
}
/** Save a value that ARRIVED from another device: never announced. True when something changed. */
export async function applyChatModes(chatId: string, patch: ChatModes): Promise<boolean> {
  const before = (await readAll())[chatId] ?? {};
  const p = clean(patch);
  if ((p.effort === undefined || p.effort === before.effort) && (p.fast === undefined || p.fast === before.fast)) return false;
  await write(chatId, p);
  return true;
}
async function write(chatId: string, patch: Entry): Promise<void> {
  const p = cleanEntry(patch);
  if (!chatId || (p.effort === undefined && p.fast === undefined && p.mode === undefined)) return;
  await serial(async () => {
    try {
      const all = await readAll();
      const merged: Record<string, Entry> = { ...all }; delete merged[chatId];   // re-inserted last, so the oldest entries are the ones a full file drops
      merged[chatId] = { ...(all[chatId] ?? {}), ...p };
      const ids = Object.keys(merged); for (const id of ids.slice(0, Math.max(0, ids.length - MAX_CHATS))) delete merged[id];
      await fs.promises.mkdir(path.dirname(file()), { recursive: true });
      await atomicWrite(file(), JSON.stringify({ v: 1, chats: merged }));
    } catch (cause) { reportFailure({ what: 'remember this chat\'s Fast mode and effort level', cause, where: 'chat-modes' }); throw cause; }
  });
}

/** The effort levels Claude Code's `--effort` flag takes. "auto" is not one: it means "the device's own", which is what a start without the flag gives. */
const LAUNCH_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'max'];
export interface LaunchModes { effort?: string; fast?: boolean }
/**
 * What a chat that is starting again (a resume, a move) is LAUNCHED with, so it has ITS OWN effort and Fast mode (2026-12-19; replaces typing `/effort` and `/fast` after the start).
 * WHY at launch and not typed: a typed command is recorded in the chat file as a command row that every device (and every watcher) would draw, it races with Claude Code's own start-up prompts, and it
 * could not be told apart from a command the person typed. Claude Code takes the effort as `--effort <level>` and Fast mode as `fastMode` in a `--settings` file; both apply to this session only and are
 * not saved over the device's own default (a saved default comes only from the person's own `/effort` and `/fast`). A chat with no value of its own gets no flag: it starts as it always did.
 */
export async function launchModesOf(conversationId: string): Promise<LaunchModes> {
  return launchable(await chatModesOf(conversationId));
}
/** The values Claude Code takes at launch ('auto' is its own default: no flag). */
export function launchable(own: ChatModes): LaunchModes {
  return { ...(own.effort !== undefined && LAUNCH_EFFORTS.includes(own.effort) ? { effort: own.effort } : {}), ...(own.fast !== undefined ? { fast: own.fast } : {}) };
}
