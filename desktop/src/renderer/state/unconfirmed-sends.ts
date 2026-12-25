// Messages to a chat another computer runs that it has not confirmed taking, by their words and files. The same words sent again go under the SAME
// number, so that computer runs them once (main/mesh/watch/send-ledger.ts); edited words or other files are a new message.
// WHY saved: a reload or a restart must not give an unconfirmed draft a new number. (A Claude Code chat's own copy is state/pending-queue-send.ts.)
export interface UnconfirmedSend { sessionId: string; sendId: string; sent: string; box: string; paths: string[] }

const PREFIX = 'youcoded:unconfirmed-send:';
const key = (sendId: string): string => PREFIX + sendId;

export function allUnconfirmedSends(): UnconfirmedSend[] {
  const storage = typeof window === 'undefined' ? undefined : window.localStorage;
  if (!storage) return [];
  const out: UnconfirmedSend[] = [];
  for (let n = 0; n < storage.length; n++) {
    const k = storage.key(n);
    if (!k?.startsWith(PREFIX)) continue;
    try {
      const r = JSON.parse(storage.getItem(k)!) as UnconfirmedSend;
      if (typeof r.sessionId === 'string' && typeof r.sendId === 'string' && typeof r.sent === 'string' && typeof r.box === 'string' && Array.isArray(r.paths)) out.push(r);
    } catch { /* benign: an unreadable row is skipped, never a reason to refuse a send */ }
  }
  return out;
}

export function unconfirmedSendId(sessionId: string, sent: string, paths: string[], inFlight: ReadonlySet<string>): string | undefined {
  const files = JSON.stringify(paths);
  // (one still on its way is a separate message the person meant, not a lost answer)
  return allUnconfirmedSends().find((r) => r.sessionId === sessionId && r.sent === sent && JSON.stringify(r.paths) === files && !inFlight.has(r.sendId))?.sendId;
}
/** Old ones nobody sent again are let go, oldest first. */
const MAX = 50;
export function saveUnconfirmedSend(r: UnconfirmedSend): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  window.localStorage.setItem(key(r.sendId), JSON.stringify(r));
  // (a send's number starts with its time, so sorted numbers are oldest first: state/send-ids.ts)
  const ids = allUnconfirmedSends().map((x) => x.sendId).sort();
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX))) forgetUnconfirmedSend(id);
}
export function forgetUnconfirmedSend(sendId: string): void { if (typeof window !== 'undefined') window.localStorage?.removeItem(key(sendId)); }
