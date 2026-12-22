// Puts the stored title back on a resumed native session: nothing else re-pushes an existing name, so the pill would
// stay on 'Resuming…'. The stored title already includes a name the user typed.
import { isRealSessionName } from '../shared/session-title';

export interface ResumeTitleDeps {
  /** Reads the stored title for this native conversation. Native ids are
   *  identity-mapped, so the session id IS the store's record id. */
  getStoredTitle: (sessionId: string) => Promise<string | undefined>;
  /** Pushes the name onto the live session — the same SESSION_RENAMED send +
   *  broadcastRename pair the title feeder's onTitle uses. */
  onTitle: (sessionId: string, title: string, opts?: { provisional: boolean }) => void;
  /** The Resume Browser row's own name for this session — its opening words
   *  when nothing better exists. Optional so a caller without a session store
   *  keeps the old stored-title-only behaviour. */
  getOpeningTitle?: (sessionId: string) => Promise<string | undefined>;
}

/** Returns the applied title or null (for tests). Never throws: a resume must not fail over a title. */
export async function reapplyStoredTitle(
  deps: ResumeTitleDeps,
  sessionId: string,
): Promise<string | null> {
  try {
    const stored = await deps.getStoredTitle(sessionId);
    // Only a REAL name, never a placeholder over a good live one.
    if (isRealSessionName(stored)) {
      const title = stored!.trim();
      deps.onTitle(sessionId, title);
      return title;
    }
    // No stored title: show the opening words, as the Resume Browser row does. PROVISIONAL, or
    // the namer would never give the conversation a real title.
    const opening = await deps.getOpeningTitle?.(sessionId);
    if (!isRealSessionName(opening)) return null;
    const title = opening!.trim();
    deps.onTitle(sessionId, title, { provisional: true });
    return title;
  } catch {
    return null;
  }
}

/** The live name for "does it have a title?" checks: the provisional opening words do not count. */
export function nameForTitleCheck(liveName: string | undefined, provisional: string | undefined): string | undefined {
  return liveName !== undefined && liveName === provisional ? undefined : liveName;
}

/** The provisional names planted on resumed pills. Every reader of a live name must ask here, or the
 *  namer is told to keep the raw first message as the title. */
export function createProvisionalTitles() {
  const planted = new Map<string, string>();
  return {
    mark(sessionId: string, title: string): void { planted.set(sessionId, title); },
    /** The live name for a "does it have a title?" check. */
    forTitleCheck(sessionId: string, liveName: string | undefined): string | undefined {
      return nameForTitleCheck(liveName, planted.get(sessionId));
    },
    /** The name the namer's review prompt may call "current" ('' = none). */
    forNamer(sessionId: string, liveName: string | undefined): string {
      return nameForTitleCheck(liveName, planted.get(sessionId)) ?? '';
    },
  };
}
