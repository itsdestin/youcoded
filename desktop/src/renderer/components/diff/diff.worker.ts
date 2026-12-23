import { diffRowsFromStrings, type DiffRow } from './diff-rows';

export type DiffRequest = { oldStr: string; newStr: string };
export type DiffReply = { ok: true; rows: DiffRow[] } | { ok: false };

// A browser worker: even the collapsed preview would otherwise compare large unrelated files synchronously and
// freeze the chat before drawing.
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<DiffRequest>) => void;
  postMessage: (reply: DiffReply) => void;
};
scope.onmessage = ({ data }) => {
  try { scope.postMessage({ ok: true, rows: diffRowsFromStrings(data.oldStr, data.newStr) }); }
  catch { scope.postMessage({ ok: false }); }
};
