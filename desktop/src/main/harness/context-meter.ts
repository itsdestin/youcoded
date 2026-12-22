// Honest context-meter numbers: a step's output counts only as far as it is kept, so reasoning is
// counted ONLY when the next request replays it.

// `reasoningTokens` is a subset of `outputTokens`; unreported = nothing subtracted.
export function replayedOutputTokens(u: { outputTokens: number; reasoningTokens?: number; reasoningReplayed: boolean }): number {
  const reasoning = Math.min(Math.max(0, u.reasoningTokens ?? 0), Math.max(0, u.outputTokens));
  return u.reasoningReplayed ? u.outputTokens : Math.max(0, u.outputTokens - reasoning);
}

// The provider-counted prompt plus what stays; the reserved output cap is never part of it.
export function contextUsedAfterStep(u: { inputTokens: number; outputTokens: number; reasoningTokens?: number; reasoningReplayed: boolean }): number {
  return Math.max(0, u.inputTokens) + replayedOutputTokens(u);
}

/** True when a step's saved assistant messages carry thinking back to the model on the next request. */
export function carriesReasoning(messages: readonly { role: string; content: unknown }[]): boolean {
  return messages.some(m => m.role === 'assistant' && Array.isArray(m.content)
    && (m.content as any[]).some(p => p?.type === 'reasoning'));
}
