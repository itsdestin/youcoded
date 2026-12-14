// The models Antigravity (`agy`) offered, kept between runs so the model picker can list them without starting agy.
// WHY a cache at all: the only place agy names its models is the answer to `session/new`, and a probe session leaves an empty
// conversation in agy's own history, so the picker must never probe on every open. We record the list from every chat that
// starts and probe at most once, when nothing is cached yet.
// Plain data only (ids and display names agy itself sent); no credentials. Atomic write (temp + rename), owner-only file.
import fs from 'node:fs';
import path from 'node:path';
import type { AcpSessionSetup } from './acp-types';

export interface AgyModelRow { modelId: string; name: string }
export interface AgyModelList { models: AgyModelRow[]; currentModelId?: string }
export interface AgyModelCacheData extends AgyModelList { at: number }

export const AGY_MODELS_FILE = 'agy-models.json';

function rowsOf(value: unknown): AgyModelRow[] {
  if (!Array.isArray(value)) return [];
  const rows: AgyModelRow[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { modelId, name } = item as { modelId?: unknown; name?: unknown };
    if (typeof modelId !== 'string' || !modelId) continue;
    // WHY the id as a fallback name: a row must always have something to show; agy's own name wins whenever it sent one.
    rows.push({ modelId, name: typeof name === 'string' && name ? name : modelId });
  }
  return rows;
}

/** The model list inside a `session/new` / resume answer, in agy's own order. Null when agy offered none. */
export function parseAgyModels(setup: Pick<AcpSessionSetup, 'models'> | null | undefined): AgyModelList | null {
  const models = rowsOf(setup?.models?.availableModels);
  if (models.length === 0) return null;
  const current = setup?.models?.currentModelId;
  return { models, ...(typeof current === 'string' && models.some((m) => m.modelId === current) ? { currentModelId: current } : {}) };
}

export class AgyModelCache {
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  /** The saved list, or null when there is none or the file is unreadable (a torn file is "no cache", never an error). */
  async read(): Promise<AgyModelCacheData | null> {
    let raw: string;
    try { raw = await fs.promises.readFile(this.file, 'utf8'); } catch { return null; /* benign: no file yet */ }
    try {
      const data = JSON.parse(raw) as { models?: unknown; currentModelId?: unknown; at?: unknown };
      const models = rowsOf(data?.models);
      if (models.length === 0) return null;
      const current = typeof data.currentModelId === 'string' && models.some((m) => m.modelId === data.currentModelId) ? { currentModelId: data.currentModelId } : {};
      return { models, ...current, at: typeof data.at === 'number' ? data.at : 0 };
    } catch { return null; /* benign: a torn or foreign file counts as no cache; the next start rewrites it */ }
  }

  /** Save the list a successful start/resume/probe answered. An answer with no models never replaces a good list. */
  async record(setup: Pick<AcpSessionSetup, 'models'> | null | undefined): Promise<AgyModelCacheData | null> {
    const list = parseAgyModels(setup);
    if (!list) return null;
    const data: AgyModelCacheData = { ...list, at: this.now() };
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
