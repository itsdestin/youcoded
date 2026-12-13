// The context size (250k / 500k / 1M) each ChatGPT or OpenRouter chat runs at,
// remembered across close/resume and app restarts, in ~/.youcoded/context-sizes.json.
//
// WHY this exists (card #342, Destin: "each chatgpt/openrouter/native session should
// have its OWN stored context settings ... the option in the assistant settings panel
// just serves as a default and never impacts active sessions"): the size used to be
// read from the global setting every time a chat started or resumed, so changing the
// default silently resized every old chat the next time it opened, and a chat could
// not be resized on its own at all.
//
// WHY a separate file keyed by session id: the same reasons as permission-mode-store.ts
// (the transcript is append-only and synced; slug-repair moves transcript files). It is
// per-machine on purpose, like the permission mode: another computer reopening the same
// conversation uses its own saved size, or its default (approved in the walkthrough).
//
// Writes go through NativeHome.mutateJson (the dev instance and the built app share
// ~/.youcoded, so the file lock is mandatory — native-home invariant).
import type { NativeHome } from '../native-home';
import { log } from '../logger';
import { isContextMode, type ContextMode } from '../../shared/context-preferences';

const FILE = 'context-sizes.json';
type SizeFile = { v: 1; sizes: Record<string, ContextMode> };

function sizesOf(raw: unknown): Record<string, ContextMode> {
  const sizes = (raw as Partial<SizeFile> | null)?.sizes;
  return sizes && typeof sizes === 'object' && !Array.isArray(sizes) ? { ...sizes } : {};
}

export class ContextSizeStore {
  constructor(private home: NativeHome) {}

  /** The saved size for this chat, or null when none was ever saved here. A
   *  hand-edited or corrupt value reads as null — the caller then uses the default
   *  for new chats, never a guessed size. */
  get(sessionId: string): ContextMode | null {
    let raw: unknown;
    // readJson rethrows non-ENOENT I/O errors; an unreadable file must not stop a
    // chat from resuming, it just means "nothing saved".
    try { raw = this.home.readJson(FILE); } catch (err) {
      log('WARN', 'ContextSizeStore', 'could not read saved context sizes; using the default for new chats', { error: String(err) });
      return null;
    }
    const mode = sizesOf(raw)[sessionId];
    return isContextMode(mode) ? mode : null;
  }

  /** `latest` is read INSIDE the file lock, for the same reason as
   *  PermissionModeStore.set: two quick picks must not let the older one land last. */
  async set(sessionId: string, latest: () => ContextMode): Promise<void> {
    await this.home.mutateJson(FILE, (current) => ({
      v: 1,
      sizes: { ...sizesOf(current), [sessionId]: latest() },
    } satisfies SizeFile));
  }
}
