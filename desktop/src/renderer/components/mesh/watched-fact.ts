// Read by the watch strip and by the move popup, so both say the same facts about a watched chat.
import { useEffect, useState } from 'react';
import { isRemoteMode } from '../../platform';
import type { MeshChatFact } from '../../../shared/mesh-devices-types';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** What the Mesh's list says about the watched chat. Undefined until answered; null when the list has no such chat. */
// WHY only this chat is asked for: it is asked again at every change, and reading every chat the person has each time froze the app's main process.
// A tab whose chat id is not known reads the whole list and is matched by the version a start-failed record names.
export function useWatchedFact(chatId: string | undefined, version: string | undefined): MeshChatFact | null | undefined {
  const [seen, setSeen] = useState<{ of: string; fact: MeshChatFact | null }>();
  const of = chatId ?? version;
  useEffect(() => {
    const b = bridge();
    if (!b?.chats || !of) return undefined;
    // WHY a visiting browser reads through its own call: the list is closed to it, and it gets only an open chat's failure record
    const read = (): Promise<MeshChatFact[]> => (isRemoteMode() ? (chatId && b.visitRecord ? b.visitRecord(chatId).then((f) => (f ? [f as MeshChatFact] : [])) : Promise.resolve([])) : b.chats(chatId));
    let live = true;
    const ask = (): void => { void read().then((facts) => { if (live) setSeen({ of, fact: facts.find((f) => (chatId ? f.chatId === chatId : f.startFailed?.version === version)) ?? null }); }, () => undefined /* benign: asked again at the next change */); };
    ask();
    const off = b.onNoticesChanged?.(ask);
    return () => { live = false; off?.(); };
  }, [chatId, version, of]);
  return seen && seen.of === of ? seen.fact : undefined;
}
