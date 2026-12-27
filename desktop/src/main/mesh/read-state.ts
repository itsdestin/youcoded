// Read / unread and the red dot, the same on every device. They are per-chat settings (control/settings.ts), so they travel like a chat's note.
// Three fields, so that neither side can undo the other: `unread` is what the device RUNNING the chat last left unread; `readTo` is how far anyone
// has read (only ever rises, so a late or repeated reading changes nothing newer); `waits` is the running device's red dot.
import type { SettingValue } from './control/settings';

export type UnreadKind = 'reply' | 'note' | 'failure';
export type Waits = 'needs-you' | 'error';
export interface Unread { kind: UnreadKind; label?: string; at: number }
export interface ReadStateMesh {
  settingsOf(chat: string): Promise<Record<string, SettingValue>>;
  setSetting(chat: string, field: string, value: SettingValue): Promise<boolean>;
  knowsChat(chat: string): Promise<boolean>;
}

const MAX_LABEL = 120;
/** A chat made from another (Resume this version) starts read and not red. */
export const READ_STATE_FIELDS: readonly string[] = ['unread', 'readTo', 'waits'];

function unreadOf(s: Record<string, SettingValue>): Unread | null {
  if (typeof s.unread !== 'string') return null;
  try {
    const u = JSON.parse(s.unread) as { kind?: unknown; label?: unknown; at?: unknown } | null;
    if (!u || (u.kind !== 'reply' && u.kind !== 'note' && u.kind !== 'failure') || typeof u.at !== 'number' || !Number.isSafeInteger(u.at)) return null;
    return { kind: u.kind, ...(typeof u.label === 'string' && u.label ? { label: u.label.slice(0, MAX_LABEL) } : {}), at: u.at };
  } catch { return null; /* benign: another device sent something that is not this value: nothing is shown */ }
}
const readToOf = (s: Record<string, SettingValue>): number => { const n = Number(s.readTo ?? 0); return Number.isSafeInteger(n) ? n : 0; };

/** What a chat's settings say: what is still unread, and the running device's red dot. */
export function readState(s: Record<string, SettingValue>): { unread?: Unread; waits?: Waits } {
  const u = unreadOf(s);
  return { ...(u && u.at > readToOf(s) ? { unread: u } : {}), ...(s.waits === 'needs-you' || s.waits === 'error' ? { waits: s.waits } : {}) };
}

/** This device, running the chat, has a reply or notice that nobody watched arrive. */
export async function noteReply(mesh: ReadStateMesh, chat: string, u: Unread): Promise<void> {
  if (!(await mesh.knowsChat(chat))) return;
  const s = await mesh.settingsOf(chat);
  // WHY not simply `u.at`: the chat may have moved here from a computer whose clock ran ahead, and a new reply must not count as already read
  const at = Math.max(Math.floor(u.at), readToOf(s) + 1, (unreadOf(s)?.at ?? 0) + 1);
  await mesh.setSetting(chat, 'unread', JSON.stringify({ kind: u.kind, ...(u.label ? { label: u.label.slice(0, MAX_LABEL) } : {}), at }));
}

/** The person has seen this chat on this device. Writes nothing when nothing was unread. */
export async function noteRead(mesh: ReadStateMesh, chat: string): Promise<void> {
  const { unread } = readState(await mesh.settingsOf(chat));
  if (unread) await mesh.setSetting(chat, 'readTo', String(unread.at));
}

/** The running chat's red dot started (needs you, error) or ended. */
export async function noteWaits(mesh: ReadStateMesh, chat: string, waits: Waits | null): Promise<void> {
  if (!(await mesh.knowsChat(chat))) return;
  if (waits === null && !(await mesh.settingsOf(chat)).waits) return;
  await mesh.setSetting(chat, 'waits', waits ?? '');
}
