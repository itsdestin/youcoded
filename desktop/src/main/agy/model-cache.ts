// The model FAMILIES Antigravity (`agy`) offered (and each family's thinking levels), kept between runs so the model picker can list them without starting agy.
// WHY a cache at all: the only place agy names its models is the answer to `session/new`, and a probe session leaves an empty
// conversation in agy's own history, so the picker must never probe on every open. We record the list from every chat that
// starts and probe at most once, when nothing is cached yet.
// Plain data only (ids and display names agy itself sent); no credentials. Atomic write (temp + rename), owner-only file.
import fs from 'node:fs';
import path from 'node:path';
import type { AcpSessionSetup } from './acp-types';
import { familiesFromLegacy, parseConfigOptions, splitLegacyId } from './config-options';
import { isRecord } from './acp-types';
import type { AgyFamily, AgyLevel } from '../../shared/agy-model-types';

/** `current` is agy's OWN default pair (what a chat that never chose gets), not any one chat's choice. */
export interface AgyModelList { families: AgyFamily[]; current: { family: string; level?: string } }
export interface AgyModelCacheData extends AgyModelList { at: number }

export const AGY_MODELS_FILE = 'agy-models.json';

function legacyRows(value: unknown): Array<{ modelId: string; name: string }> {
  if (!Array.isArray(value)) return [];
  const rows: Array<{ modelId: string; name: string }> = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.modelId !== 'string' || !item.modelId) continue;
    // WHY the id as a fallback name: a row must always have something to show; agy's own name wins whenever it sent one.
    rows.push({ modelId: item.modelId, name: typeof item.name === 'string' && item.name ? item.name : item.modelId });
  }
  return rows;
}

function levelsOf(value: unknown): AgyLevel[] {
  if (!Array.isArray(value)) return [];
  return value.filter((l): l is AgyLevel => isRecord(l) && typeof l.value === 'string' && !!l.value)
    .map((l) => ({ value: l.value, name: typeof l.name === 'string' && l.name ? l.name : l.value }));
}

/**
 * The family list inside a `session/new` / resume answer, in agy's own order. Null when agy offered none.
 * WHY both sources: configOptions name the families and the CURRENT family's levels exactly (measured); the other families' levels
 * are only visible through the legacy composite ids (suffix low|medium|high|xhigh), so those fill in what was not seen live.
 */
export function parseAgyModels(setup: Partial<AcpSessionSetup> | null | undefined): AgyModelList | null {
  const legacy = familiesFromLegacy(legacyRows(setup?.models?.availableModels));
  const view = parseConfigOptions(setup?.configOptions);
  if (view) {
    const families = view.modelOptions.map((o) => ({
      id: o.value, name: o.name,
      levels: o.value === view.model ? view.levels : legacy.find((f) => f.id === o.value)?.levels ?? [],
    }));
    return { families, current: { family: view.model, ...(view.level ? { level: view.level } : {}) } };
  }
  if (legacy.length === 0) return null;
  const currentId = setup?.models?.currentModelId;
  const split = typeof currentId === 'string' ? splitLegacyId(currentId) : null;
  const family = split && legacy.some((f) => f.id === split.family) ? split : null;
  return { families: legacy, current: family ? { family: family.family, ...(family.level ? { level: family.level } : {}) } : { family: legacy[0].id } };
}

/** The saved file in either format: the current one, or the older flat `{ models, currentModelId }` (rebuilt into families). */
function parseSaved(data: unknown): AgyModelList | null {
  if (!isRecord(data)) return null;
  if (Array.isArray(data.families)) {
    const families: AgyFamily[] = [];
    for (const f of data.families) {
      if (!isRecord(f) || typeof f.id !== 'string' || !f.id) continue;
      families.push({ id: f.id, name: typeof f.name === 'string' && f.name ? f.name : f.id, levels: levelsOf(f.levels) });
    }
    if (families.length === 0) return null;
    const c = isRecord(data.current) ? data.current : {};
    const family = typeof c.family === 'string' && families.some((f) => f.id === c.family) ? c.family : families[0].id;
    return { families, current: { family, ...(typeof c.level === 'string' ? { level: c.level } : {}) } };
  }
  return parseAgyModels({ sessionId: '', models: { availableModels: legacyRows(data.models) as never, ...(typeof data.currentModelId === 'string' ? { currentModelId: data.currentModelId } : {}) } });
}

export class AgyModelCache {
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  /** The saved list, or null when there is none or the file is unreadable (a torn file is "no cache", never an error). */
  async read(): Promise<AgyModelCacheData | null> {
    let raw: string;
    try { raw = await fs.promises.readFile(this.file, 'utf8'); } catch { return null; /* benign: no file yet */ }
    try {
      const list = parseSaved(JSON.parse(raw));
      if (!list) return null;
      const at = (JSON.parse(raw) as { at?: unknown }).at;
      return { ...list, at: typeof at === 'number' ? at : 0 };
    } catch { return null; /* benign: a torn or foreign file counts as no cache; the next start rewrites it */ }
  }

  /**
   * Save the list a successful start/resume/probe answered. An answer with no models never replaces a good list.
   * `keepCurrent`: the answer came from RESUMING a chat, so its current pair is that chat's own choice, not agy's default; the saved default stays.
   */
  async record(setup: Partial<AcpSessionSetup> | null | undefined, opts: { keepCurrent?: boolean } = {}): Promise<AgyModelCacheData | null> {
    const list = parseAgyModels(setup);
    if (!list) return null;
    const before = opts.keepCurrent ? await this.read() : null;
    const keep = before && list.families.some((f) => f.id === before.current.family);
    const data: AgyModelCacheData = { ...list, ...(keep ? { current: before.current } : {}), at: this.now() };
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${this.now()}.tmp`;
    try {
      await fs.promises.writeFile(temp, JSON.stringify(data), { mode: 0o600 });
      await fs.promises.rename(temp, this.file);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => { /* benign: the temp file is already gone */ });
      throw error;
    }
    return data;
  }
}
