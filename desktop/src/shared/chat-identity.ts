// A chat has one identity, the Mesh's (`chatId`); its file names on this computer are only properties of it. A chat that moved away and back is listed under a fresh file name (`placedAs`),
// older files linger (`leftovers`), and whatever was saved earlier (a page's chats, a draft, a tab) may hold any of them. Compare a chat with a row or a tab only through these two.

interface Fact { chatId: string; sessionId: string; placedAs?: string; leftovers?: string[] }
/** `claude-code:<id>` and `<id>` name one chat. */
const bare = (name: string): string => name.slice(name.indexOf(':') + 1);

/** The list row of the chat called `name`: its Mesh id, its own id, or the name of any file of it here. */
export function rowForChat<T extends { sessionId: string; mesh?: Fact }>(rows: readonly T[], name: string | null | undefined): T | undefined {
  if (!name) return undefined;
  const id = bare(name);
  // (the exact file first: a row is never passed over for another that merely remembers the name)
  return rows.find((r) => r.sessionId === name) ?? rows.find((r) => !!r.mesh && (r.mesh.chatId === name || r.mesh.sessionId === id || r.mesh.placedAs === id || !!r.mesh.leftovers?.includes(id)));
}

/** Does this open tab run the chat called `name` here? A tab that only watches another device's chat has no file of its own, and does not. */
export function tabRunsChat(tab: { resumeSessionId?: string; chatId?: string }, name: string): boolean {
  if (!tab.resumeSessionId) return false;
  return tab.resumeSessionId === bare(name) || (!!tab.chatId && bare(tab.chatId) === bare(name));
}

/** Whether a chat is here is the Mesh's answer, never whether a file of it is: it is missing only on the device that runs it, while its lines are still coming (resume writes the file again from what is held). */
export const notHereYet = (f: { isThisDevice: boolean; contents?: string }): boolean => f.isThisDevice && f.contents !== 'here';
