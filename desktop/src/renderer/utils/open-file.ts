// Every "Open in default app" button. openPath answers with the OS's error text ('' on success),
// so ignoring the answer makes a button that silently does nothing.
import { announceFailed } from './announce';

export function openFile(path: string, what = 'open the file'): void {
  if (!window.claude.shell?.openPath) return;
  void Promise.resolve(window.claude.shell.openPath(path)).then(
    (err) => { if (typeof err === 'string' && err) announceFailed(what, err); },
    (e) => announceFailed(what, e),
  );
}
