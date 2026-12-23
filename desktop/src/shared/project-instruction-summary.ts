// Context records send only source summaries; full bodies stay in the host until one row is requested.
export interface ProjectInstructionSummary {
  path: string;
  truncated: boolean;
  note?: string | null;
  /** Same-folder instructions file that was not used (only one per folder is). */
  notUsed?: string | null;
  /** This file was pulled in by an `@` line in that one. */
  importedBy?: string;
  /** `@` lines in this file that were left out, and why. */
  skippedImports?: SkippedImport[];
}

export type SkippedImportReason = 'outside' | 'private' | 'missing' | 'too-deep' | 'too-big' | 'not-text' | 'limit' | 'unreadable';
export interface SkippedImport { path: string; reason: SkippedImportReason }
