// "Paste a new key" on a chat's error card should land on the OpenRouter key box, not just on Settings (iPhone sweep F-8).
// The card that owns the box (ModelProvidersPopup's OpenRouterBlock) mounts only after Settings has opened and navigated, so a
// plain event would be missed: the request is remembered here and the card takes it on mount. It expires after a few
// seconds so a request whose navigation never happened cannot open the box at some later, unrelated visit.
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
