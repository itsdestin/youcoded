import { TABLE_ERROR_FLAG } from '../shared/table-error-flag';

/** What to send back when a remote message handler THREW. Without it the phone waits its full 30 s and shows
 *  "Request <type> timed out", hiding the real reason. A request with an id is answered at once with the
 *  failure flag (as ipc/channel-table.ts does); a push has no one waiting, so this returns null (logged). */
export function failedMessageAnswer(
  raw: Buffer | string,
  err: unknown,
): { type: string; id: string; payload: { ok: false; error: string; tableHandlerFailed: true } } | null {
  const message = err instanceof Error ? err.message : String(err);
  let type: unknown; let id: unknown;
  try { ({ type, id } = JSON.parse(raw.toString())); } catch { /* unparseable: nothing to answer */ }
  console.warn(`[remote-server] handler for ${String(type)} failed:`, message);
  if (typeof type !== 'string' || typeof id !== 'string' || !id) return null;
  return { type, id, payload: { ok: false, error: message, [TABLE_ERROR_FLAG]: true } as { ok: false; error: string; tableHandlerFailed: true } };
}
