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

export interface ChatModes { effort?: string; fast?: boolean }
export const EFFORT_VALUES = ['low', 'medium', 'high', 'max', 'auto'] as const;
// Resolved per call (not at load): the home folder is a test's to redirect.
const file = () => path.join(os.homedir(), '.claude', 'youcoded-chat-modes.json');
// WHY a cap: every chat ever opened would otherwise stay in the file for good. The oldest entries go first; a chat that loses its entry simply starts from the device's last choice again.
const MAX_CHATS = 2000;

const clean = (m: unknown): ChatModes => {
  const o = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
  return { ...(typeof o.effort === 'string' && (EFFORT_VALUES as readonly string[]).includes(o.effort) ? { effort: o.effort } : {}), ...(typeof o.fast === 'boolean' ? { fast: o.fast } : {}) };
};

// One read-merge-write at a time (same reason as ipc/modes.ts: two quick saves must not erase each other).
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => { /* benign: only the queue's copy; the caller gets its own failure */ }); return next; };

async function readAll(): Promise<Record<string, ChatModes>> {
  try {
    const raw = JSON.parse(await fs.promises.readFile(file(), 'utf-8')) as { chats?: Record<string, unknown> };
    const out: Record<string, ChatModes> = {};
    for (const [id, v] of Object.entries(raw?.chats && typeof raw.chats === 'object' ? raw.chats : {})) out[id] = clean(v);
    return out;
  } catch { return {}; /* benign: no file yet (or an unreadable one): every chat starts from the device's last choice */ }
}

const deviceFile = () => path.join(os.homedir(), '.claude', 'youcoded-model-modes.json');
/** This device's last choice (ipc/modes.ts keeps it): what a chat that never set a value starts from. */
export async function deviceModes(): Promise<{ fast: boolean; effort: string }> {
  try { const m = JSON.parse(await fs.promises.readFile(deviceFile(), 'utf-8')) as { fast?: unknown; effort?: unknown }; return { fast: m.fast === true, effort: typeof m.effort === 'string' ? m.effort : 'auto' }; } catch { return { fast: false, effort: 'auto' }; /* benign: no file yet = the built-in defaults */ }
}

/** This chat's own values; a field the chat never set is absent. */
export async function chatModesOf(chatId: string): Promise<ChatModes> { return (await readAll())[chatId] ?? {}; }

/** Save a change made on THIS device and tell the Mesh bridge (which writes it into the chat's settings). `chat` = the Mesh's id for the chat (`claude-code:<id>`), when it has one. */
export async function setChatModes(chatId: string, patch: ChatModes, meshChat?: string | null): Promise<void> {
  await write(chatId, patch);
  if (meshChat) emitLocalRecordChange({ kind: 'chat', chat: meshChat, fields: clean(patch) });
}
/** A value saved under a window's tab id before Claude Code reported the chat's own id (the first seconds of a new chat) moves to that id. */
export async function adoptChatModes(fromId: string, toId: string): Promise<void> {
  if (!fromId || !toId || fromId === toId) return;
  const own = (await readAll())[fromId]; if (!own || (own.effort === undefined && own.fast === undefined)) return;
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
async function write(chatId: string, patch: ChatModes): Promise<void> {
  const p = clean(patch);
  if (!chatId || (p.effort === undefined && p.fast === undefined)) return;
  await serial(async () => {
    try {
      const all = await readAll();
      const merged: Record<string, ChatModes> = { ...all }; delete merged[chatId];   // re-inserted last, so the oldest entries are the ones a full file drops
      merged[chatId] = { ...(all[chatId] ?? {}), ...p };
      const ids = Object.keys(merged); for (const id of ids.slice(0, Math.max(0, ids.length - MAX_CHATS))) delete merged[id];
      await fs.promises.mkdir(path.dirname(file()), { recursive: true });
      await atomicWrite(file(), JSON.stringify({ v: 1, chats: merged }));
    } catch (cause) { reportFailure({ what: 'remember this chat\'s Fast mode and effort level', cause, where: 'chat-modes' }); throw cause; }
  });
}

/**
 * What to type into a chat that is starting again (a resume, a move) so it has ITS OWN effort and Fast mode, not whatever Claude Code starts with.
 * WHY only when it could differ: Claude Code keeps an effort level of its own (not "max") and a Fast mode as the default for new sessions (read from its program text, not run), which is this device's last choice;
 * a chat whose value already equals that needs nothing typed. "max" and Fast ON are session-only in Claude Code (a new session starts without them), so they are always typed.
 */
export function commandsAtStart(own: ChatModes, last: { fast: boolean; effort: string }): string[] {
  const out: string[] = [];
  if (own.effort !== undefined && (own.effort !== last.effort || own.effort === 'max')) out.push(`/effort ${own.effort}\r`);
  if (own.fast !== undefined && (own.fast !== last.fast || own.fast === true)) out.push(`/fast ${own.fast ? 'on' : 'off'}\r`);
  return out;
}

export interface RestoreDeps {
  conversationId: string;
  /** True while a Claude Code question or a half-typed message holds the terminal (the same guard the typed /fast and /effort of a watching device use): nothing is typed then. */
  blocked(): boolean;
  /** Type one command into the chat's terminal. False: it could not be sent. */
  send(text: string): boolean;
  wait(ms: number): Promise<void>;
}
/**
 * Re-apply a chat's own effort and Fast mode after it started again.
 * WHY each command waits for the message box on its own (2026-12-19, review): `blocked()` is true unless the computer POSITIVELY reads the message box as the focus (session-screens.ts queueInputBlock), so a resume menu, a trust
 * prompt, a question or a half-typed message all hold it, and the Enter of a command can never answer one. It is asked again before EVERY command (the first one can itself change what is on screen), and the wait is long (about two
 * minutes in all, a trust prompt waits for a person) because the SessionStart report arrives before Claude Code draws its first prompt.
 * Returns what happened, for the log: 'nothing' (no value that differs), 'sent', or 'gave-up' (the terminal never became free; the chat keeps Claude Code's own values until the next change: said in the log, never guessed).
 */
export async function restoreChatModes(d: RestoreDeps, tries = 120, stepMs = 1000): Promise<'nothing' | 'sent' | 'gave-up'> {
  const cmds = commandsAtStart(await chatModesOf(d.conversationId), await deviceModes());
  if (cmds.length === 0) return 'nothing';
  let left = tries;
  for (const c of cmds) {
    while (d.blocked()) { if (--left <= 0) return 'gave-up'; await d.wait(stepMs); }
    if (!d.send(c)) return 'gave-up';
    await d.wait(300);   // let the screen show the command's own result before the next one is judged
  }
  return 'sent';
}
