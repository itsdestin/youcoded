// The model FAMILIES Antigravity (`agy`) offered (and each family's thinking levels), kept between runs so the model picker can list them without starting agy.
// WHY a cache at all: the only place agy names its models is the answer to `session/new`, and a probe session leaves an empty
// conversation in agy's own history, so the picker must never probe on every open. We record the list from every chat that
// starts and probe at most once, when nothing is cached yet.
// Plain data only (ids and display names agy itself sent); no credentials. Atomic write (temp + rename), owner-only file.
import fs from 'node:fs';
import path from 'node:path';
import type { AcpSessionSetup } from './acp-types';
import { choices, levelsFromComposite, parseConfigOptions } from './config-options';
import { isRecord } from './acp-types';
import type { AgyFamily } from '../../shared/agy-model-types';

/** `current` is agy's OWN default pair (what a chat that never chose gets), not any one chat's choice. */
export interface AgyModelList { families: AgyFamily[]; current: { family: string; level?: string } }
export interface AgyModelCacheData extends AgyModelList { at: number }

export const AGY_MODELS_FILE = 'agy-models.json';

/**
 * The family list inside a `session/new` / resume answer, in agy's own order. Null when agy offered none.
 * WHY two lists: `configOptions` names every family but only the CURRENT family's levels; the other families' levels show only in
 * the composite ids of `models.availableModels` (suffix low|medium|high|xhigh).
 */
export function parseAgyModels(setup: Partial<AcpSessionSetup> | null | undefined): AgyModelList | null {
  const view = parseConfigOptions(setup?.configOptions);
  if (!view) return null;
  const levels = levelsFromComposite(setup?.models?.availableModels);
  const families = view.modelOptions.map((o) => ({ id: o.value, name: o.name, levels: o.value === view.model ? view.levels : levels.get(o.value) ?? [] }));
  return { families, current: { family: view.model, ...(view.level ? { level: view.level } : {}) } };
}

function parseSaved(data: unknown): AgyModelList | null {
  if (!isRecord(data) || !Array.isArray(data.families)) return null;
  const families: AgyFamily[] = [];
  for (const f of data.families) {
    if (!isRecord(f) || typeof f.id !== 'string' || !f.id) continue;
    families.push({ id: f.id, name: typeof f.name === 'string' && f.name ? f.name : f.id, levels: choices(f.levels) });
  }
  if (families.length === 0) return null;
  const c = isRecord(data.current) ? data.current : {};
  const family = typeof c.family === 'string' && families.some((f) => f.id === c.family) ? c.family : families[0].id;
  return { families, current: { family, ...(typeof c.level === 'string' ? { level: c.level } : {}) } };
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
