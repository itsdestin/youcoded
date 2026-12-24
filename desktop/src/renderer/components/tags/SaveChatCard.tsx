// "Save as document" in Session details: the chat's messages and replies as a Markdown file. The computer's window
// gets a save box (main/ipc/chat-export.ts); a phone or browser gets the words and saves them itself.
import { useCallback, useState } from 'react';
import { Button, CARD_LEVEL_1, ErrorState, SettingRow } from '../ui';
import { useSessionSelector } from '../../state/chat-context';
import type { SessionChatState } from '../../state/chat-types';
import { announce } from '../../utils/announce';
import { saveTextHere } from '../../utils/save-text';

/** What a surface knows about the chat: open chats need the id alone, a past one also its engine and folder. */
export interface SaveChatTarget { sessionId: string; provider?: string; projectSlug?: string }

const hasNoMessages = (s: SessionChatState) => !s.timeline.some((e) => e.kind === 'user' || e.kind === 'assistant-turn');

export function SaveChatCard({ chat, title }: { chat: SaveChatTarget; title: string }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Only an open chat is in the store; a past one has messages by definition, so it stays pressable.
  const empty = useSessionSelector(chat.sessionId, hasNoMessages, false);

  // Session details scrolls and this is its last card, so a failure would otherwise appear below the fold.
  const showFailure = useCallback((el: HTMLDivElement | null) => el?.scrollIntoView?.({ block: 'nearest' }), []);

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const res = await window.claude.session.exportDocument({ ...chat, title });
      if (!res.ok) {
        if ('error' in res) setFailure(res.error);
      } else if (res.saved) {
        announce(`Saved ${res.fileName}`);
      } else if (await saveTextHere(res.fileName, res.markdown)) {
        announce(`Saving ${res.fileName} to this device…`);
      }
    } catch (e) {
      setFailure(`Couldn't save the document: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <div className={`${CARD_LEVEL_1} px-3 py-1`}>
        <SettingRow header variant="item" title="Save as document"
          description={empty ? 'Nothing to save yet' : 'Your messages and the replies, in one file'}
          control={<Button variant="secondary" size="sm" disabled={empty || busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</Button>} />
      </div>
      {failure && <div ref={showFailure}><ErrorState variant="inline" message={failure} onRetry={() => void save()} busy={busy} /></div>}
    </section>
  );
}
