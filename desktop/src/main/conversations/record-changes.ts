// record-changes.ts — "a tag or a project was edited HERE", announced to whoever keeps the Mesh's copy.
// WHY a small bus and not calls at each screen's handler: tags are changed from the desktop windows AND from a phone (ipc/tags.ts is one body for both), and projects from several Settings paths. The registries are the one place every
// local edit passes, so they announce; the Mesh bridge (mesh-records-bridge.ts) listens. A change that ARRIVED from another device is written to the files by the apply functions, which never announce, so nothing echoes back.
import { reportFailure } from '../report-failure';

export type RecordChange =
  | { kind: 'tag'; id: string; fields: { label?: string; color?: string; archived?: boolean; deleted?: boolean } }
  // a chat's own effort level / Fast mode (chat-modes.ts); `chat` is the Mesh's id for the chat
  | { kind: 'chat'; chat: string; fields: { effort?: string; fast?: boolean } }
  | { kind: 'project'; name: string; fields: { displayName?: string; description?: string; /** space-separated tokens: stops made, and stops lifted */ stops?: string; onAgain?: string; removed?: boolean } };

const listeners = new Set<(c: RecordChange) => void>();
export function onLocalRecordChange(fn: (c: RecordChange) => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }
export function emitLocalRecordChange(c: RecordChange): void {
  for (const l of listeners) { try { l(c); } catch (cause) { reportFailure({ what: 'tell the other devices about a tag or project change (it stays on this one)', cause, where: 'records.change' }); } }
}
