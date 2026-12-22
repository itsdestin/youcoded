// How long models take to load on THIS machine (~/.youcoded/engine/load-times.json, never synced). Only Linux
// can measure real load bytes; elsewhere the bar fills by time. Best-effort: a lost file means no estimate.

import * as fs from 'fs';
import { atomicWrite } from '../atomic-write';

interface Entry { ms: number; sizeBytes: number | null }
interface FileShape { v: 1; models: Record<string, Entry> }

/** Ignore a "load" shorter than this — it was a model already in memory. */
const MIN_MS = 1_000;
const MAX_ENTRIES = 50;

export class LoadTimes {
  private models = new Map<string, Entry>();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {
    void fs.promises.readFile(filePath, 'utf8').then((raw) => {
      const parsed = JSON.parse(raw) as Partial<FileShape>;
      for (const [id, e] of Object.entries(parsed.models ?? {})) {
        // Anything recorded while the file was being read wins over the old value.
        if (typeof e?.ms === 'number' && e.ms > 0 && !this.models.has(id)) {
          this.models.set(id, { ms: e.ms, sizeBytes: typeof e.sizeBytes === 'number' ? e.sizeBytes : null });
        }
      }
    }).catch(() => { /* no history yet, or unreadable — start fresh */ });
  }

  /** Milliseconds this model's load is expected to take, or null with no basis. */
  expected(modelId: string, sizeBytes: number | null): number | null {
    const own = this.models.get(modelId);
    if (own) return Math.round(own.ms);
    if (!sizeBytes) return null;
    // The machine's typical speed (median bytes per ms) across other models.
    const rates = [...this.models.values()]
      .filter((e) => e.sizeBytes && e.sizeBytes > 0)
      .map((e) => e.sizeBytes! / e.ms)
      .sort((a, b) => a - b);
    if (!rates.length) return null;
    return Math.round(sizeBytes / rates[Math.floor(rates.length / 2)]);
  }

  /** Averaged with the last one, so one slow load moves the estimate only halfway. */
  record(modelId: string, sizeBytes: number | null, ms: number): void {
    if (!(ms >= MIN_MS)) return;
    const prev = this.models.get(modelId);
    this.models.delete(modelId); // re-insert last, so the oldest falls off first
    this.models.set(modelId, { ms: prev ? (prev.ms + ms) / 2 : ms, sizeBytes });
    while (this.models.size > MAX_ENTRIES) this.models.delete(this.models.keys().next().value!);
    const body: FileShape = { v: 1, models: Object.fromEntries(this.models) };
    // Serialized, so an older save cannot land over a newer one.
    this.writing = this.writing.then(() => atomicWrite(this.filePath, JSON.stringify(body)))
      .catch(() => { /* best-effort */ });
  }
}
