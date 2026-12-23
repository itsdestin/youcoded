// Context records send only source summaries; full bodies stay in the host until one row is requested.
export interface ProjectInstructionSummary {
  path: string;
  truncated: boolean;
  note?: string | null;
  /** Same-folder instructions file that was not used (only one per folder is). */
  notUsed?: string | null;
}
