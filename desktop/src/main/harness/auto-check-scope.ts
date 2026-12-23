// What Full auto still checks although Auto edit would allow it without asking.
// Type-only imports: scripts run this file directly with node (no build step).

/** True = send it to the automatic check. `subject` is the tool's permission subject. */
export function checkedDespiteAutoEdit(_tool: string, _subject: string | undefined): boolean {
  return true;
}
