// A message a person typed that is still waiting when its chat is continued on another computer: the watching window has heard of it, so the
// computer that now has the chat keeps it in its own list, not sent. One synced flag says whose list it is in; every other computer forgets
// its copy, so it is never offered in two places, and never again once it is sent or removed.
//
//   words:<message id>:<first 8 of the device id>   in that computer's list
//   words:<message id>:done                         sent or deleted by the computer that typed it: in nobody's
import type { MoveHostApp } from './move-bridge';
import { kindOfChatId } from '../../shared/mesh-chat-kind';

const WORDS = 'words:';
const DONE = 'done';
export const wordsDoneFlag = (id: string): string => `${WORDS}${id}:${DONE}`;

// WHY one at a time per device and chat: two changes heard at once would both see "not taken in yet"
const queues = new WeakMap<object, Map<string, Promise<void>>>();
export function carryWaiting(owner: object, o: Carry): Promise<void> {
  const by = queues.get(owner) ?? new Map<string, Promise<void>>(); queues.set(owner, by);
  // read now, not when its turn comes: the watch this was heard on closes once the chat starts here
  const heard = o.hostHere ? o.app?.watchedWaiting?.(o.chat) ?? [] : [];
  const next = (by.get(o.chat) ?? Promise.resolve()).then(() => carry(o, heard));
  by.set(o.chat, next.catch(() => undefined /* benign: the caller gets the failure; this copy only keeps the queue moving */));
  return next;
}
interface Carry {
  chat: string;
  /** Read when this run starts, not when it was asked for. */
  flags(): Promise<Record<string, unknown>>;
  hostHere: boolean;
  self: string;
  app: Partial<Pick<MoveHostApp, 'dropUnsent' | 'watchedWaiting' | 'takeInWaiting'>> | null;
  /** The conversation ids the chat has had on this device besides its own. */
  ids(): string[];
  setFlag(name: string, on: boolean): Promise<void>;
  /** The copy kept here of an attached file that is not on this computer. */
  copyOf(file: string): Promise<string | null>;
}
async function carry(o: Carry, heard: import('../../shared/mesh-devices-types').MeshUnsentRow[]): Promise<void> {
  const app = o.app; if (!app) return;
  const own = o.chat.slice(o.chat.indexOf(':') + 1); const kind = kindOfChatId(o.chat); const me = o.self.slice(0, 8);
  const owners = new Map<string, string[]>();
  for (const [name, on] of Object.entries(await o.flags())) {
    if (!on || !name.startsWith(WORDS)) continue;
    const [, id, device] = name.split(':');
    owners.set(id, [...owners.get(id) ?? [], device]);
  }
  for (const [id, by] of owners) if (by.includes(DONE) || !by.includes(me)) await app.dropUnsent?.(kind, [own, ...o.ids()], id);
  if (!o.hostHere) return;
  // (one already marked as this computer's was taken in before: sent or removed since, it must not come back)
  const rows = heard.filter((r) => !owners.get(r.id)?.some((d) => d === me || d === DONE));
  if (!rows.length || !app.takeInWaiting) return;
  // WHY the words change too: they begin with the file's path, and a path that differs from the attached one is drawn as a second file
  const here = await Promise.all(rows.map(async (r) => {
    const attachments = await Promise.all(r.attachments.map(async (f) => await o.copyOf(f) ?? f));
    const moved = (words: string) => r.attachments.reduce((out, from, i) => out.split(from).join(attachments[i]), words);
    return { ...r, attachments, text: moved(r.text), content: moved(r.content) };
  }));
  await app.takeInWaiting(kind, own, here);
  // kept first, marked second: a kill between the two takes them in again under the same ids
  for (const r of rows) {
    await o.setFlag(`${WORDS}${r.id}:${me}`, true);
    for (const other of owners.get(r.id) ?? []) await o.setFlag(`${WORDS}${r.id}:${other}`, false);
  }
}
