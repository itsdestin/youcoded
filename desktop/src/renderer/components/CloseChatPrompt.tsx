// Closing a running chat: the prompt, and saving what was chosen on it before the chat goes.
import { applyCloseChoices } from '../state/close-prompt-writes';
import CloseSessionPrompt from './CloseSessionPrompt';

export function CloseChatPrompt({ chatId, name, onDismiss, onClose }: {
  chatId: string | null;
  name: string | undefined;
  onDismiss: () => void;
  onClose: (chatId: string, name: string | undefined) => void;
}) {
  return (
    <CloseSessionPrompt
      open={chatId !== null}
      sessionName={name}
      sessionId={chatId}
      onCancel={onDismiss}
      onCloseAnyway={() => {
        // WHY: after a failed save, the person may close without the choices that would not land.
        if (chatId) onClose(chatId, name);
        onDismiss();
      }}
      onConfirm={async (result) => {
        if (!chatId) return [];
        // Every field is a DELTA from what the prompt loaded: a tag or priority the person cleared is sent as a value.
        // WHY awaited, and the chat stays open when a write fails: otherwise a tag, pin or note they chose would vanish
        // with the chat. The prompt shows which parts failed and offers Try again.
        const failed = await applyCloseChoices(chatId, result);
        if (failed.length > 0) return failed;
        onClose(chatId, name);
        onDismiss();
        return [];
      }}
    />
  );
}
