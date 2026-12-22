// When a paired device was last used (unused ones are signed out). Hidden while online or
// when unknown.
export function lastUsedText(online: boolean, lastSeenAt: number): string {
  if (online || !lastSeenAt) return '';
  return ` · Last used ${new Date(lastSeenAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}
