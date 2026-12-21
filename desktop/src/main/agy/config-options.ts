// Reads agy's ACP `configOptions` (the answer to session/new, session/set_config_option, and the config_option_update push).
// WHY a pure module: the manager, the host and the model cache all need the same reading, and it is the part that must tolerate agy drift.
// Measured live 2026-12-14: option `model` lists FAMILIES; option `thought_level` lists the levels of the CURRENT family (absent for the
// Orchestrators, carbon has no xhigh). `models.availableModels` names the same pairs as composite ids.
import { isRecord } from './acp-types';
import type { AgyConfigState, AgyLevel, AgyMode } from '../../shared/agy-model-types';

export interface ConfigView {
  /** The current family id. */
  model: string;
  modelOptions: AgyLevel[];
  /** The CURRENT family's levels; empty when agy sent no thought_level option. */
  levels: AgyLevel[];
  level?: string;
  /** agy's modes the app may offer, in agy's order, and the one it says is on. */
  modes: AgyMode[];
  mode?: string;
}

/**
 * WHY filtered: a mode that skips every question is out of scope for the app (no switch for agy's --dangerously-skip-permissions). 1.5.32
 * reports none (default, accept-edits, auto, plan); should an update add one, it must not appear in the cycle by itself.
 */
const SKIPS_EVERY_QUESTION = /yolo|bypass|danger|skip|unrestricted|full[-_ ]?(?:access|auto)|never[-_ ]?ask/i;

function modesOf(value: unknown): AgyMode[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).filter((m) => typeof m.value === 'string' && m.value !== '').map((m) => ({
    value: m.value as string, name: typeof m.name === 'string' && m.name ? m.name : m.value as string,
    ...(typeof m.description === 'string' && m.description ? { description: m.description } : {}),
  })).filter((m) => !SKIPS_EVERY_QUESTION.test(m.value) && !SKIPS_EVERY_QUESTION.test(m.name));
}

/** agy's `{ value, name }` choices; anything else in the list is left out. */
export function choices(value: unknown): AgyLevel[] {
  if (!Array.isArray(value)) return [];
  const out: AgyLevel[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.value !== 'string' || !item.value) continue;
    // WHY the value as a fallback name: a choice must always have something to show; agy's own name wins when it sent one.
    out.push({ value: item.value, name: typeof item.name === 'string' && item.name ? item.name : item.value });
  }
  return out;
}

/** The model and thought_level options inside a `configOptions` array, or null when there is no usable `model` option. */
export function parseConfigOptions(configOptions: unknown): ConfigView | null {
  if (!Array.isArray(configOptions)) return null;
  const find = (id: string) => configOptions.find((o): o is Record<string, unknown> => isRecord(o) && o.id === id);
  const model = find('model');
  const modelOptions = choices(model?.options);
  if (!model || typeof model.currentValue !== 'string' || modelOptions.length === 0) return null;
  const levels = choices(find('thought_level')?.options);
  const current = find('thought_level')?.currentValue;
  const mode = find('mode')?.currentValue;
  return {
    model: model.currentValue, modelOptions, levels,
    ...(typeof current === 'string' && levels.some((l) => l.value === current) ? { level: current } : {}),
    modes: modesOf(find('mode')?.options), ...(typeof mode === 'string' && mode ? { mode } : {}),
  };
}

/** In agy's own order and words (measured: xhigh is shown as "Extra"). */
const LEVEL_SUFFIXES: AgyLevel[] = [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }];

/** Every family's levels, from the composite ids of `models.availableModels` ('gemini-4-neon-xhigh' = family gemini-4-neon, level xhigh). */
export function levelsFromComposite(availableModels: unknown): Map<string, AgyLevel[]> {
  const ids = (Array.isArray(availableModels) ? availableModels : []).map((m) => (isRecord(m) ? m.modelId : undefined)).filter((id): id is string => typeof id === 'string');
  const byFamily = new Map<string, AgyLevel[]>();
  for (const level of LEVEL_SUFFIXES) {
    for (const id of new Set(ids)) {
      if (!id.endsWith(`-${level.value}`)) continue;
      const family = id.slice(0, -level.value.length - 1);
      byFamily.set(family, [...(byFamily.get(family) ?? []), level]);
    }
  }
  return byFamily;
}

/** The renderer-facing state for a view: the current family's own name, the current level and the levels on offer. */
export function configState(view: ConfigView): AgyConfigState {
  const family = view.modelOptions.find((o) => o.value === view.model);
  const level = view.levels.find((l) => l.value === view.level);
  return { family: { id: view.model, name: family?.name ?? view.model }, ...(level ? { level } : {}), levels: view.levels, ...(view.mode ? { mode: view.mode } : {}), ...(view.modes.length ? { modes: view.modes } : {}) };
}
