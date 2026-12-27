// What the Mesh knows is wrong or unfinished about one chat: a line on its Resume row, a small chip in the open chat.
import { useEffect, useState } from 'react';
import { Tooltip } from '../ui';
import type { MeshChatFact } from '../../../shared/mesh-devices-types';
import { chatTroubleWords } from './mesh-words';

/** This copy is behind and the device with the rest is off. A total above what is held means lines are known to be missing (chat-facts.ts). */
const newerElsewhere = (f: MeshChatFact): boolean => !f.isThisDevice && !f.deviceOnline && f.contents === 'here' && (f.bytesTotal ?? 0) > f.bytesHere;

/** `waiting` is the list's own label: the open chat already shows what was typed. */
function troubles(f: MeshChatFact | undefined, waiting: boolean): Array<keyof typeof chatTroubleWords> {
  if (!f) return [];
  return [
    ...(waiting && (f.notSentYet || newerElsewhere(f)) ? ['waiting' as const] : []),
    ...(f.syncStopped ? ['stopped' as const] : []),
    ...(f.unreadable?.length ? ['unreadable' as const] : []),
  ];
}

export function ChatTroubleMark({ fact }: { fact: MeshChatFact | undefined }) {
  return (
    <>
      {troubles(fact, true).map((t) => <p key={t} className="text-2xs text-fg-muted mt-0.5">{chatTroubleWords[t].line}</p>)}
    </>
  );
}

export function ChatTroubleChip({ chatId }: { chatId: string | null | undefined }) {
  const [got, setGot] = useState<MeshChatFact>();
  useEffect(() => {
    if (!chatId) return undefined;
    const ask = () => {
      void window.claude.mesh?.chats?.(chatId)
        .then((facts) => setGot(facts.find((f) => f.chatId === chatId)))
        .catch(() => { /* benign: the next poke asks again */ });
    };
    ask();
    return window.claude.mesh?.onNoticesChanged?.(ask);
  }, [chatId]);
  const fact = got?.chatId === chatId ? got : undefined;
  return (
    <>
      {troubles(fact, false).map((t) => (
        <Tooltip key={t} text={chatTroubleWords[t].line}>
          <span className="px-1.5 py-0.5 rounded-sm bg-panel border border-edge-dim text-warning-fg truncate">{chatTroubleWords[t].chip}</span>
        </Tooltip>
      ))}
    </>
  );
}
