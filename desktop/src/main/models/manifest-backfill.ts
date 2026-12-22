// Writes manifests for models downloaded before manifests existed, so they can
// offer "Add vision". Never blocks the model list; lookups are strictly
// sequential to avoid Hugging Face rate limits.
//
// Identity is the file's SHA-256 ONLY, and exactly one repo must match: repos
// publish same-named files at identical sizes with different content and
// projectors. A failed lookup writes nothing; only a fully successful "none"
// writes `repo: null`, re-asked after RECHECK_AFTER_MS.
import { sha256Hex } from '../file-digest';
import * as fs from 'fs';
import * as path from 'path';
import type {
  CuratedModel, DownloadManifest, HFSearchHit, QuantOption,
} from '../../shared/model-manager-types';
import { parseGgufName } from './quant-parser';
import { writeBackfillManifest } from './download-manifest';
import { CuratedCatalog } from './curated-catalog';
import { HfClient } from './hf-client';

/** A complete download on disk with no manifest. */
export interface BackfillCandidate {
  dir: string;
  /** Basename with `.gguf`; the manifest's key. */
  firstFileName: string;
  /** From `-of-000NN`; else 1. */
  parts: number;
  bytesPublished: number;
}

/** Injected so tests need no network and nothing reaches Hugging Face by accident. */
export interface BackfillLookups {
  curated(): Promise<CuratedModel[]>;
  search(query: string): Promise<HFSearchHit[]>;
  quantOptions(repo: string): Promise<QuantOption[]>;
  now(): number;
}

// A traffic budget only: the hash decides, so listing more hits is safe.
const MAX_SEARCH_CANDIDATES = 30;

// Pre-filter only, never evidence (different builds can differ by under 1 KB).
// 1% skips wrong quants before a multi-GB read.
const SIZE_TOLERANCE = 0.01;

// A search can succeed and still be wrong, so a miss expires.
const RECHECK_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** Only a backfill writes `repo: null` with `completedAt` (writeManifest requires
 *  a repo). */
export function isStaleBackfillMiss(manifest: DownloadManifest, now: number): boolean {
  if (manifest.repo !== null || manifest.completedAt == null) return false;
  return now - (manifest.repoCheckedAt ?? 0) > RECHECK_AFTER_MS;
}

export function defaultBackfillLookups(userDataDir: string, fetchImpl?: typeof fetch): BackfillLookups {
  const curated = new CuratedCatalog(userDataDir, fetchImpl as any);
  const hf = new HfClient(fetchImpl as any);
  return {
    curated: () => curated.get(),
    search: (q) => hf.search(q),
    quantOptions: (repo) => hf.quantOptions(repo),
    now: () => Date.now(),
  };
}

/** 'unsloth/gemma-4-12b-it-GGUF' → 'gemma-4-12b-it', as parseGgufName reads it. */
export function curatedRepoStem(hfRepo: string): string {
  const name = hfRepo.split('/').pop() ?? hfRepo;
  return name.replace(/-GGUF$/i, '');
}

/** Split names are positional, so part 1 + count gives the set. */
function partFileNames(c: BackfillCandidate): string[] {
  const suffix = /-(\d{5})-of-(\d{5})\.gguf$/i;
  const m = suffix.exec(c.firstFileName);
  if (!m || c.parts <= 1) return [c.firstFileName];
  const out: string[] = [];
  for (let i = 1; i <= c.parts; i++) {
    out.push(c.firstFileName.replace(suffix, `-${String(i).padStart(5, '0')}-of-${m[2]}.gguf`));
  }
  return out;
}

/** The closest reading of when the download finished. */
function fileModifiedAt(file: string): number | null {
  try { return Math.round(fs.statSync(file).mtimeMs); } catch { return null; }
}

function keyOf(c: BackfillCandidate): string { return path.join(c.dir, c.firstFileName); }

export class ManifestBackfill {
  // One pass at a time.
  private pass: Promise<void> | null = null;
  // One lookup per model per app run, so failures aren't retried on every render.
  private attempted = new Set<string>();

  constructor(private look: BackfillLookups) {}

  /** Returns at once: the caller must not wait on the network. */
  kick(candidates: BackfillCandidate[]): void {
    if (this.pass) return;
    const todo = candidates.filter((c) => !this.attempted.has(keyOf(c)));
    if (todo.length === 0) return;
    // setImmediate: an async body runs synchronously to its first await, and
    // CuratedCatalog reads disk before that.
    this.pass = new Promise<void>((resolve) => {
      setImmediate(() => {
        void (async () => {
          try {
            await this.run(todo);
          } catch {
            // Unreachable today (run() catches per model); kept so a stuck latch cannot
            // wedge the backfill and hang whenIdle().
          } finally {
            // Cleared BEFORE resolving so a waiter can kick a new pass.
            this.pass = null;
            resolve();
          }
        })();
      });
    });
  }

  /** Used by tests before removing fixtures. */
  whenIdle(): Promise<void> { return this.pass ?? Promise.resolve(); }

  private async run(todo: BackfillCandidate[]): Promise<void> {
    for (const c of todo) {
      this.attempted.add(keyOf(c));
      try {
        await this.resolveOne(c);
      } catch {
        // Lookup did not finish: write nothing, so it never hardens into `repo: null`.
      }
    }
  }

  private async resolveOne(c: BackfillCandidate): Promise<void> {
    const parsed = parseGgufName(c.firstFileName);
    // No quant in the name: don't invent one; leave the model alone.
    if (!parsed) return;

    // Disk hash computed at most once: it can be a 30 GB read.
    let diskHash: string | null = null;
    const sameFile = async (option: QuantOption): Promise<boolean> => {
      // `lfs.oid` is the sha256; a repo without one cannot be proved, so refuse.
      const oid = option.sha256ByFile[option.files[0]];
      if (!oid) return false;
      // Lazy: hashing is huge, so only after a repo passed the cheap filters.
      if (diskHash === null) diskHash = await sha256Hex(path.join(c.dir, c.firstFileName));
      return oid === diskHash;
    };

    // 1. Curated list, offline. Still needs hash proof; a likely publisher is not one.
    const named = await this.curatedRepoFor(parsed.base, parsed.quant);
    if (named) {
      const option = await this.confirm(named, c, parsed.quant);
      if (option && await sameFile(option)) { this.record(c, named, parsed.quant, option); return; }
    }

    // 2. One search; check every hit, collect only hash matches.
    const hits = await this.look.search(parsed.base);
    const repos = hits.map((h) => h.repo).filter((r) => r !== named).slice(0, MAX_SEARCH_CANDIDATES);
    const confirmed: { repo: string; option: QuantOption }[] = [];
    for (const repo of repos) {
      const option = await this.confirm(repo, c, parsed.quant);
      if (option && await sameFile(option)) confirmed.push({ repo, option });
    }
    // Exactly one proven repo, else "not found". Two mirrors may ship different
    // projectors, so choosing would be a guess.
    const match = confirmed.length === 1 ? confirmed[0] : null;
    this.record(c, match?.repo ?? null, parsed.quant, match?.option ?? null);
  }

  /** Exact matches on repo stem and default quant. */
  private async curatedRepoFor(stem: string, quant: string): Promise<string | null> {
    const curated = await this.look.curated();
    const hit = curated.find((m) => curatedRepoStem(m.hfRepo) === stem && m.quantDefault === quant);
    return hit?.hfRepo ?? null;
  }

  /** Cheap filter before hashing (sameFile decides identity): exact quant string,
   *  part count, first filename, and size within SIZE_TOLERANCE. No fuzzy matching. */
  private async confirm(
    repo: string, c: BackfillCandidate, quant: string
  ): Promise<QuantOption | null> {
    const options = await this.look.quantOptions(repo);
    // Match the file name inside the find: two options can share a quant name.
    const option = options.find((o) => o.quant === quant
      && (o.files[0].split('/').pop() ?? o.files[0]) === c.firstFileName);
    if (!option) return null;
    if (option.files.length !== c.parts) return null;
    if (Math.abs(option.totalSizeBytes - c.bytesPublished) > c.bytesPublished * SIZE_TOLERANCE) return null;
    return option;
  }

  private record(
    c: BackfillCandidate, repo: string | null, quant: string, option: QuantOption | null
  ): void {
    const at = fileModifiedAt(path.join(c.dir, c.firstFileName)) ?? this.look.now();
    // On a miss only the on-disk names are known.
    const files = option ? option.files : partFileNames(c);
    const manifest: DownloadManifest = {
      v: 1,
      repo,
      quant,
      files,
      // Always what is on disk.
      totalSizeBytes: c.bytesPublished,
      // null = not known.
      sha256ByFile: option?.sha256ByFile ?? Object.fromEntries(files.map((f) => [f, null])),
      // The weights' mtime; "now" would read as a live download.
      startedAt: at,
      completedAt: at,
      ...(option?.visionFile ? { visionFile: option.visionFile } : {}),
      // Only a miss expires.
      ...(repo === null ? { repoCheckedAt: this.look.now() } : {}),
    };
    writeBackfillManifest(c.dir, c.firstFileName, manifest);
  }
}
