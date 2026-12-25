/** What the assistant is told when the person says No to a call. The harness writes it; a screen reads it to know the
 *  call never ran (it is saved in the chat's transcript, so keep the words: older chats carry them). */
export const DECLINED_RESULT = 'The user declined this action. Ask what they would like instead, or try a different approach.';

/** WHY it opens with DECLINED_RESULT's first sentence: that is how a saved chat is read as a No (tool-result-words.ts). */
const WITH_NOTE = 'The user declined this action. They wrote: ';
export const MAX_NOTE = 2000;

/** The note a screen sent with a No, tidied; undefined for anything else (it comes from outside this process). */
export function cleanNote(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim().slice(0, MAX_NOTE).trim() || undefined : undefined;
}

export const declinedResult = (note?: string): string => (note ? WITH_NOTE + note : DECLINED_RESULT);

/** A No by the person, with or without words of theirs. */
export const isDeclinedResult = (result: string): boolean => result === DECLINED_RESULT || result.startsWith(WITH_NOTE);

/** What the person wrote with their No, read back from a saved result. */
export function declinedNote(result: string | undefined): string | null {
  if (result?.startsWith(WITH_NOTE)) return result.slice(WITH_NOTE.length).trim() || null;
  // Claude Code's own terminal menu.
  return /the user said:\n([\s\S]+)$/.exec(result ?? '')?.[1]?.trim() || null;
}
