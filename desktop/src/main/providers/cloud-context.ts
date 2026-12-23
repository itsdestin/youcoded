import type { CatalogModel, ProviderType } from '../../shared/provider-types';
import type { ContextPreferences } from '../../shared/context-preferences';

// "250k" keeps Codex's 272k default; "1M" admits windows up to 1.2M, not more. Reply reserve and
// compaction margins belong to the harness budget planners.
const STANDARD_CEILING = 272_000;
const MEDIUM_CEILING = 500_000;
const LONG_CEILING = 1_200_000;

function windowSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Resolve an operating budget without changing the catalog's capability data.
 *  Unknown metadata stays unknown; model names and local-engine caps are not
 *  part of this policy. The provider TYPE matters, never its user-defined id. */
export function cloudContextLength(type: ProviderType | undefined, model: CatalogModel | undefined, preferences: ContextPreferences): number | null {
  const ordinary = windowSize(model?.contextLength);
  if (type !== 'chatgpt' && type !== 'openrouter') return ordinary;

  const mode = preferences[type];
  // Above standard, ChatGPT needs its supported maximum, not the 272k default.
  const expanded = mode !== 'standard';
  const maximum = type === 'chatgpt' ? windowSize(model?.maxContextLength) : ordinary;
  // Standard mode also respects a maximum smaller than the advertised default.
  // Older cached ChatGPT rows lack the maximum; never guess that they support 1M.
  const supported = expanded
    ? maximum ?? ordinary
    : ordinary === null ? maximum : maximum === null ? ordinary : Math.min(ordinary, maximum);
  const ceiling = mode === 'long' ? LONG_CEILING : mode === 'medium' ? MEDIUM_CEILING : STANDARD_CEILING;
  return supported === null ? null : Math.min(supported, ceiling);
}
