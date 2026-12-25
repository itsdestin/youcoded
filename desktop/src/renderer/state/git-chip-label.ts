// The status bar's Git Branch chip text. Kept apart from StatusBar.tsx so it can be tested on its own.
/**
 * "youcoded-dev/session/work-cards" → "youcoded-dev · work-cards": the repo first, and the
 * generic "session/" prefix dropped (feat/ and fix/ stay).
 */
export function gitChipLabel(label: string): string {
  const slash = label.indexOf('/');
  if (slash < 0) return label;
  const repo = label.slice(0, slash);
  const branch = label.slice(slash + 1).replace(/^session\//, '');
  return `${repo} · ${branch}`;
}
