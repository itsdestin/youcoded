// This device's record of marketplace comments held for review: the public thread never
// returns them, so without it the author's comment just vanishes (GET /auth/export has them
// but is limited to 5 calls an hour). This device only; dropped once the comment appears in
// the public list.

export interface HeldComment {
  id: string;
  text: string;
  /** Unix seconds when the post returned (the response carries no server stamp). */
  created_at: number;
}

const KEY = 'youcoded:marketplace:held-comments';
/** Per plugin, per account; oldest fall off. */
const MAX_PER_PLUGIN = 20;

/** userId → pluginId → newest first. By account, so a shared machine stays private. */
type HeldStore = Record<string, Record<string, HeldComment[]>>;

function readStore(storage: Storage): HeldStore {
  try {
    const raw = storage.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as HeldStore) : {};
  } catch {
    return {};
  }
}

function writeStore(storage: Storage, store: HeldStore): void {
  try { storage.setItem(KEY, JSON.stringify(store)); } catch { /* quota / private mode — keep in memory only */ }
}

function listOf(store: HeldStore, userId: string, pluginId: string): HeldComment[] {
  const list = store[userId]?.[pluginId];
  return Array.isArray(list)
    ? list.filter((c) => c && typeof c.id === 'string' && typeof c.text === 'string' && typeof c.created_at === 'number')
    : [];
}

export function readHeldComments(storage: Storage, userId: string, pluginId: string): HeldComment[] {
  return listOf(readStore(storage), userId, pluginId);
}

export function rememberHeldComment(storage: Storage, userId: string, pluginId: string, comment: HeldComment): HeldComment[] {
  const store = readStore(storage);
  const current = listOf(store, userId, pluginId).filter((c) => c.id !== comment.id);
  const next = [comment, ...current].slice(0, MAX_PER_PLUGIN);
  (store[userId] ??= {})[pluginId] = next;
  writeStore(storage, store);
  return next;
}

/** Returns the plugin's new list. */
export function forgetHeldComments(storage: Storage, userId: string, pluginId: string, ids: string[]): HeldComment[] {
  const store = readStore(storage);
  const current = listOf(store, userId, pluginId);
  const next = current.filter((c) => !ids.includes(c.id));
  if (next.length === current.length) return current;
  if (next.length === 0) delete store[userId]?.[pluginId];
  else (store[userId] ??= {})[pluginId] = next;
  writeStore(storage, store);
  return next;
}
