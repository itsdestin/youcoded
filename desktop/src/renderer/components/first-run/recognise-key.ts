// Whose API key was pasted, read from its prefix. Longer prefixes come first:
// `sk-ant-` and `sk-or-` also start with OpenAI's bare `sk-`.
import { DIRECT_PROVIDERS, PROVIDERS, type DirectProviderType } from '../../../shared/provider-types';

export type KeyService = DirectProviderType | 'openrouter';

export const KEY_SERVICES: readonly KeyService[] = [...DIRECT_PROVIDERS.map((d) => d.type), 'openrouter'];

export const KEY_SERVICE_LABEL = Object.fromEntries(KEY_SERVICES.map((s) => [s, PROVIDERS[s].keyLabel])) as Record<KeyService, string>;

export function recogniseKey(raw: string): KeyService | null {
  const key = raw.trim();
  if (key.startsWith('sk-ant-')) return 'anthropic';
  if (key.startsWith('sk-or-')) return 'openrouter';
  if (key.startsWith('AIza')) return 'google';
  if (key.startsWith('sk-')) return 'openai';
  return null;
}
