// Is this the first line of a helper's conversation (YouCoded's own chats)? A helper's file sits beside the chat that used it and looks like any other chat file; only its first line says otherwise.
// The same two fields session-store.ts hides a helper from Resume by (either one is enough).
export function isHelperHeader(line: string | Buffer): boolean {
  try {
    const h = JSON.parse(line.toString()) as { sessionKind?: unknown; parentSessionId?: unknown } | null;
    return !!h && (h.sessionKind === 'specialist' || (typeof h.parentSessionId === 'string' && h.parentSessionId !== ''));
  } catch { return false; /* benign: not a header we know: treated as an ordinary chat */ }
}
