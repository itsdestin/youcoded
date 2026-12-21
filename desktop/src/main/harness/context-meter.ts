// Honest numbers for the context meter and the step's output (plan §5).
//
// WHY: the meter used to add the step's WHOLE output to its prompt. A step that thought for 32,000 tokens and then
// was cut off read as "22,823 in + 32,000 out = 54,823 used" although the next request carries only what was KEPT
// of that step. All three reference harnesses count the last request's real prompt plus an estimate for what has
// been added since (pi estimate.ts estimateContextTokens, opencode compaction.ts, Hermes); opencode's own comments
// (its compaction and context-usage modules) admit their meter over-counts because it always adds reasoning, "on the
// assumption it is replayed" — so ours counts reasoning ONLY when the next request will really contain it.

/** The part of a step's output that will be in the next request: what it wrote, plus its thinking only when the
 *  thinking is replayed. `reasoningTokens` is a SUBSET of `outputTokens` (pi Usage.reasoning, opencode's usage module
 *  output = total - reasoning, Hermes); an unreported reasoning count means nothing is subtracted. */
export function replayedOutputTokens(u: { outputTokens: number; reasoningTokens?: number; reasoningReplayed: boolean }): number {
  const reasoning = Math.min(Math.max(0, u.reasoningTokens ?? 0), Math.max(0, u.outputTokens));
  return u.reasoningReplayed ? u.outputTokens : Math.max(0, u.outputTokens - reasoning);
}

/** How full the window is right after a step: the real prompt the provider counted, plus what the step added that
 *  stays in the conversation. The reserved output cap is never part of it. */
export function contextUsedAfterStep(u: { inputTokens: number; outputTokens: number; reasoningTokens?: number; reasoningReplayed: boolean }): number {
  return Math.max(0, u.inputTokens) + replayedOutputTokens(u);
}

/** True when a step's saved assistant messages carry thinking back to the model on the next request. */
export function carriesReasoning(messages: readonly { role: string; content: unknown }[]): boolean {
  return messages.some(m => m.role === 'assistant' && Array.isArray(m.content)
    && (m.content as any[]).some(p => p?.type === 'reasoning'));
}
