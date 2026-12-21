// The thinking level each native chat runs at, remembered across close/resume and app restarts, in
// ~/.youcoded/effort-levels.json.
//
// WHY the same shape as context-size-store.ts (Destin, 2026-12-18: "remembered per chat the same way
// the per-chat context size is"): a separate file keyed by session id, because the transcript is
// append-only and synced and slug-repair moves transcript files. Per-machine on purpose, like the
// permission mode. A chat with nothing saved reads as "auto": new chats are Auto, never a guessed level.
// Writes go through NativeHome.mutateJson (the dev instance and the built app share ~/.youcoded, so the
// file lock is mandatory — native-home invariant).
import type { NativeHome } from '../../native-home';
import { log } from '../../logger';
import { isChatEffort, type ChatEffort } from '../../../shared/reasoning-types';

const FILE = 'effort-levels.json';
type EffortFile = { v: 1; efforts: Record<string, ChatEffort> };

function effortsOf(raw: unknown): Record<string, ChatEffort> {
  const e = (raw as Partial<EffortFile> | null)?.efforts;
  return e && typeof e === 'object' && !Array.isArray(e) ? { ...e } : {};
}

export class EffortStore {
  constructor(private home: NativeHome) {}

  /** The saved choice for this chat, or 'auto' when none was ever saved or the file is unreadable.
   *  A hand-edited or corrupt value also reads as 'auto' (sends nothing). */
  get(sessionId: string): ChatEffort {
    let raw: unknown;
    try { raw = this.home.readJson(FILE); } catch (err) {
      log('WARN', 'EffortStore', 'could not read saved thinking levels; chats start on the model\u2019s default', { error: String(err) });
      return 'auto';
    }
    const v = effortsOf(raw)[sessionId];
    return isChatEffort(v) ? v : 'auto';
  }

  /** `latest` is read INSIDE the file lock (see ContextSizeStore.set): two quick picks must not let the older one land last. */
  async set(sessionId: string, latest: () => ChatEffort): Promise<void> {
    await this.home.mutateJson(FILE, (current) => ({
      v: 1,
      efforts: { ...effortsOf(current), [sessionId]: latest() },
    } satisfies EffortFile));
  }
}
