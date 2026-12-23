// The specialist model each provider gets when the person picked none. Shared: main resolves it, Settings words itself by it.
export type DelegatedTier = 'budget' | 'frontier';

// Explicit ids: a heuristic could drift to a new premium model unreviewed.
export const AUTOMATIC_DELEGATED_MODELS: Record<string, Record<DelegatedTier, string>> = {
  chatgpt: { budget: 'gpt-5.6-terra', frontier: 'gpt-5.6-sol' },
  openrouter: { budget: 'deepseek/deepseek-v4-flash-0731', frontier: 'moonshotai/kimi-k3' },
};
