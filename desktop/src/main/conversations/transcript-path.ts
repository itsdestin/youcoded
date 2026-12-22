import path from 'node:path';

// SECURITY: synced record refs must stay inside the conversation store.
// Standalone so index workers need not load the live conversation service.
export function containedTranscriptPath(root: string, ref: string): string | null {
  if (!ref || path.isAbsolute(ref)) return null;
  const resolvedRoot = path.resolve(root);
  const joined = path.resolve(resolvedRoot, ref);
  return joined.startsWith(resolvedRoot + path.sep) ? joined : null;
}
