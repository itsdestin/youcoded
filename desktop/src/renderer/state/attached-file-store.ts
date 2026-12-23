// The one attached file in the file popup (components/AttachedFileViewer.tsx): a phone or browser reading it, or a saved chat waiting for it. A store, not App state: a chip anywhere in a chat opens it.
/** No `path`: still on its way, or (`error`) it could not be had. */
export interface AttachedFile { name: string; path?: string; error?: string; retry?: () => void }
let shown: AttachedFile | null = null;
const listeners = new Set<() => void>();
export function showAttachedFile(file: AttachedFile | null): void { shown = file; listeners.forEach((l) => l()); }
export const attachedFile = (): AttachedFile | null => shown;
export function subscribeAttachedFile(l: () => void): () => void { listeners.add(l); return () => { listeners.delete(l); }; }
