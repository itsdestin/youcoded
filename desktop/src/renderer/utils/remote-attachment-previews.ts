// Pictures for attachment cards on a phone browser, where file:// cannot reach the computer: its own copy of one it
// uploaded, or the one the card asked the computer for. This page load only.
const previews = new Map<string, string>();
/** Oldest released past this. */
const MAX_KEPT = 20;

/** Keyed by the computer-side upload path. */
export function rememberAttachmentPreview(computerPath: string, file: Blob): void {
  if (!file.type.startsWith('image/')) return;  // pictures only
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const old = previews.get(computerPath);
  if (old) URL.revokeObjectURL(old);
  previews.set(computerPath, URL.createObjectURL(file));
  while (previews.size > MAX_KEPT) {
    const first = previews.keys().next().value as string;
    URL.revokeObjectURL(previews.get(first)!);
    previews.delete(first);
  }
}

export function attachmentPreviewFor(computerPath: string): string | undefined {
  const url = previews.get(computerPath);
  // Becomes an <img src>: only a blob: URL this browser minted may pass.
  return url !== undefined && /^blob:/.test(url) ? url : undefined;
}

export function clearAttachmentPreviews(): void {
  for (const u of previews.values()) URL.revokeObjectURL(u);
  previews.clear();
}
