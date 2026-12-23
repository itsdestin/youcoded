// The one attached file a phone or browser is looking at (components/AttachedFileViewer.tsx). A store, not App state: a chip anywhere in a chat opens it.
export interface AttachedFile { path: string; name: string }
let shown: AttachedFile | null = null;
const listeners = new Set<() => void>();
export function showAttachedFile(file: AttachedFile | null): void { shown = file; listeners.forEach((l) => l()); }
export const attachedFile = (): AttachedFile | null => shown;
export function subscribeAttachedFile(l: () => void): () => void { listeners.add(l); return () => { listeners.delete(l); }; }
