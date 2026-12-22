// "Paste a new key" on an error card lands on the OpenRouter key box, which mounts only after Settings navigates: the request
// is remembered briefly (so it cannot open the box on a later visit).
const WINDOW_MS = 8000;
let requestedAt = 0;
const listeners = new Set<() => void>();

export function requestOpenRouterKeyBox(): void {
  requestedAt = Date.now();
  listeners.forEach((l) => l());
}

/** True once per request, and only while it is fresh. */
export function takeOpenRouterKeyRequest(): boolean {
  if (!requestedAt || Date.now() - requestedAt > WINDOW_MS) { requestedAt = 0; return false; }
  requestedAt = 0;
  return true;
}

export function onOpenRouterKeyRequest(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
