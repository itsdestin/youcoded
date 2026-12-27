// Every "Open in default app" button. openPath answers with the OS's error text ('' on success),
// so ignoring the answer makes a button that silently does nothing.
import { announceFailed } from './announce';
import { openPathFromChat } from './chat-shell';

// `chat`: the chat that named the file, so a chat another device runs never opens this device's file of the same name.
export function openFile(path: string, what = 'open the file', chat?: string | null): void {
  if (!window.claude.shell?.openPath) return;
  void (chat ? openPathFromChat(chat, path) : Promise.resolve(window.claude.shell.openPath(path))).then(
    (err) => { if (typeof err === 'string' && err) announceFailed(what, err); },
    (e) => announceFailed(what, e),
  );
}
