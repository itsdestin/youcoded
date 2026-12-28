// What the log and a bug report keep of an error that stopped the Mesh from starting.
/** WHY cut down: a message can quote what was being read. So: one line, no long runs of letters and digits (keys, ids, path parts), 200 characters,
 *  and nothing at all of a parse error's text, which quotes the file. */
export function startReason(e: unknown): string {
  if (!(e instanceof Error)) return typeof e;
  const code = (e as NodeJS.ErrnoException).code;
  const head = `${e.name}${typeof code === 'string' ? ` ${code}` : ''}`;
  if (e instanceof SyntaxError) return head;
  return `${head}: ${e.message.split('\n')[0].replace(/[A-Za-z0-9+/=_-]{24,}/g, '…')}`.slice(0, 200);
}
