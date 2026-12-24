import { applyCloseChoices } from '../state/close-prompt-writes';
import CloseSessionPrompt, { type CloseStops } from './CloseSessionPrompt';

export function CloseChatPrompt({ chatId, name, waitingMessages, stops, onDismiss, onClose }: {
  chatId: string | null;
  name: string | undefined;
  waitingMessages?: number;
  stops?: CloseStops;
  onDismiss: () => void;
  onClose: (chatId: string) => void;
}) {
  return (
    <CloseSessionPrompt
      open={chatId !== null}
      sessionName={name}
      sessionId={chatId}
      waitingMessages={waitingMessages}
      stops={stops}
      onCancel={onDismiss}
      onCloseAnyway={() => {
        // After a failed save the person may close without those choices.
        if (chatId) onClose(chatId);
        onDismiss();
      }}
      onConfirm={async (result) => {
        if (!chatId) return [];
        // Every field is a delta. The chat stays open if a write fails, or the choice would vanish with it.
        const failed = await applyCloseChoices(chatId, result);
        if (failed.length > 0) return failed;
        onClose(chatId);
        onDismiss();
        return [];
      }}
    />
  );
}
