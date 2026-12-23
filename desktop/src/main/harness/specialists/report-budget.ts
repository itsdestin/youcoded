// Tokens ONE specialist report may take in the parent's context. Headroom-aware: a
// flat cap assumes an empty parent, and several full reports can overflow it into a
// compaction that drops the conversation. So divide what the parent can still afford
// across reporters, and take the smaller of that and the definition's cap.

/** Share of the parent's REMAINING window all reports may claim together; the
*  parent still has to work afterwards. */
const HEADROOM_FRACTION = 0.5;

/** Floor: below this a "report" is only a truncation notice, wasting the run. */
const MIN_REPORT_TOKENS = 200;

export interface ReportBudgetInput {
  /** The specialist definition's own cap (SpecialistDefinition.reportBudgetTokens). */
  staticCapTokens: number;
  /** Parent window minus occupancy. `Infinity` when unmeasurable, giving the static cap. */
  parentRemainingTokens: number;
  /** Children whose reports will land in this parent. */
  concurrentReporters: number;
}

export function computeReportBudget(i: ReportBudgetInput): number {
  // max(1, …): 0 reporters would give Infinity and disable the headroom half.
  const share = Math.floor((i.parentRemainingTokens * HEADROOM_FRACTION) / Math.max(1, i.concurrentReporters));
  return Math.max(MIN_REPORT_TOKENS, Math.min(i.staticCapTokens, share));
}
