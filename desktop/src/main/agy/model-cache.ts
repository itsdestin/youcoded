// Model families and levels agy offered, kept between runs: only `session/new` names them, and a probe session leaves an empty
// conversation in agy's history. No credentials; atomic, owner-only write.
import fs from 'node:fs';
import { atomicWrite } from '../atomic-write';
import type { AcpSessionSetup } from './acp-types';
import { choices, levelsFromComposite, parseConfigOptions } from './config-options';
import { isRecord } from './acp-types';
import type { AgyFamily } from '../../shared/agy-model-types';

/** `current` is agy's own default pair, not a chat's choice. */
export interface AgyModelList { families: AgyFamily[]; current: { family: string; level?: string } }
export interface AgyModelCacheData extends AgyModelList { at: number }

export const AGY_MODELS_FILE = 'agy-models.json';

/** Null when none offered. `configOptions` has every family but only the current one's levels; the rest come from the composite
 *  ids in `models.availableModels`. */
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

  /** Null when missing or torn. */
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

  /** An answer with no models never replaces a list. `keepCurrent` (a resume): its pair is that chat's choice, so keep the saved
   *  default. */
  async record(setup: Partial<AcpSessionSetup> | null | undefined, opts: { keepCurrent?: boolean } = {}): Promise<AgyModelCacheData | null> {
    const list = parseAgyModels(setup);
    if (!list) return null;
    const before = opts.keepCurrent ? await this.read() : null;
    const keep = before && list.families.some((f) => f.id === before.current.family);
    const data: AgyModelCacheData = { ...list, ...(keep ? { current: before.current } : {}), at: this.now() };
    await atomicWrite(this.file, JSON.stringify(data), { mode: 0o600 });
    return data;
  }
}
