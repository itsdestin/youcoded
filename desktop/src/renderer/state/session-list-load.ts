// The computer's list of open chats, asked for until it answers.
//
// WHY it retries: the welcome screen, "Welcome back" and the words saved across a reload all wait for a first answer, so one
// failed ask used to leave them waiting for the life of the window.
export function loadSessionList(
  /** False once the answer no longer matters (another computer, window gone): nothing is delivered or asked again. */
  isCurrent: () => boolean,
  onList: (list: any[]) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const live = () => !cancelled && isCurrent();
  const ask = (attempt: number) => {
    void window.claude.session.list().then(
      (list: any[]) => { if (live()) onList(list); },
      () => { if (live()) timer = setTimeout(() => ask(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt)); },
    );
  };
  ask(0);
  return () => { cancelled = true; clearTimeout(timer); };
}
