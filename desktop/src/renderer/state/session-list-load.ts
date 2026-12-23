// The computer's list of open chats, asked for until it answers: several screens wait on the
// first answer.
export function loadSessionList(
  /** False once the answer no longer matters: nothing more is delivered or asked. */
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
