// Reads agy's ACP `configOptions`, tolerating drift. Option `model` lists families; `thought_level` the current family's levels
// (absent for the Orchestrators).
import { isRecord } from './acp-types';
import type { AgyConfigState, AgyLevel, AgyMode } from '../../shared/agy-model-types';

export interface ConfigView {
  /** The current family id. */
  model: string;
  modelOptions: AgyLevel[];
  /** The CURRENT family's levels; empty when agy sent no thought_level option. */
  levels: AgyLevel[];
  level?: string;
  /** Modes the app may offer, and the one agy says is on. */
  modes: AgyMode[];
  mode?: string;
}

/** A mode that skips every question must never appear in the cycle, should an agy update add one. */
const SKIPS_EVERY_QUESTION = /yolo|bypass|danger|skip|unrestricted|full[-_ ]?(?:access|auto)|never[-_ ]?ask/i;

function modesOf(value: unknown): AgyMode[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).filter((m) => typeof m.value === 'string' && m.value !== '').map((m) => ({
    value: m.value as string, name: typeof m.name === 'string' && m.name ? m.name : m.value as string,
    ...(typeof m.description === 'string' && m.description ? { description: m.description } : {}),
  })).filter((m) => !SKIPS_EVERY_QUESTION.test(m.value) && !SKIPS_EVERY_QUESTION.test(m.name));
}

export function choices(value: unknown): AgyLevel[] {
  if (!Array.isArray(value)) return [];
  const out: AgyLevel[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.value !== 'string' || !item.value) continue;
    out.push({ value: item.value, name: typeof item.name === 'string' && item.name ? item.name : item.value });
  }
  return out;
}

/** Null when there is no usable `model` option. */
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

const LEVEL_SUFFIXES: AgyLevel[] = [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }];

/** Levels per family from composite ids ('gemini-4-neon-xhigh' = family gemini-4-neon, level xhigh). */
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
