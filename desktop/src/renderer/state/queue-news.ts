// A send that was told "not ready yet" listens here, so it asks again as soon as the computer says anything about that chat's
// queue (which it does the moment the chat is linked), not only at its next one-second retry.
const waiting = new Map<string, () => void>();
/** Resolves the next time this chat's queue is heard from. Ask for it BEFORE the question, or an answer can slip between. */
export const nextQueueNews = (sessionId: string): Promise<void> => new Promise((resolve) => { waiting.set(sessionId, resolve); });
export const queueNews = (sessionId: string): void => { waiting.get(sessionId)?.(); waiting.delete(sessionId); };
