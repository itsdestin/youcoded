// What Full auto still checks although Auto edit would allow it without asking.
// Type-only imports: scripts run this file directly with node (no build step).

/** True = send it to the automatic check. `subject` is the tool's permission subject (WebFetch: only the
 *  site, so the full address comes from `input`). */
export function checkedDespiteAutoEdit(_tool: string, _subject: string | undefined, _input: unknown): boolean {
  return true;
}
