// What the last import of the user's Claude skills into Antigravity (`agy`) brought across (main/agy/skills-sync.ts).
// Plain data for a later screen; nothing here is drawn yet.
export interface AgySkillsStatus {
  /** When the last import finished (ms since the epoch); 0 = no import has finished yet. */
  importedAt: number;
  /** Plugin names Antigravity now has. */
  imported: string[];
  /** Skills that arrived but may not work as written, each with a plain reason. */
  notConverted: Array<{ name: string; reason: string }>;
  /** Present when the last import did not finish (a note to retry, not a cause to show as fact). */
  lastError?: string;
}
