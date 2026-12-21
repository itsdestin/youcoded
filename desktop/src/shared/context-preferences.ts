export type ContextMode = 'standard' | 'medium' | 'long';
export type ContextPreferences = { openrouter: ContextMode; chatgpt: ContextMode };
export const DEFAULT_CONTEXT_PREFERENCES: ContextPreferences = { openrouter: 'medium', chatgpt: 'medium' };

export function isContextMode(value: unknown): value is ContextMode {
  return value === 'standard' || value === 'medium' || value === 'long';
}

/** The size each mode is LABELLED with in the Context popup (250k / 500k / 1M).
 *  WHY separate from cloud-context's ceilings (272k / 500k / 1.2M): a chat is
 *  "capped" only when its model holds less than the size the user picked by name,
 *  so a ChatGPT chat at 272k on "250k" is not reported as falling short. */
export const CONTEXT_MODE_NOMINAL: Record<ContextMode, number> = { standard: 250_000, medium: 500_000, long: 1_000_000 };
