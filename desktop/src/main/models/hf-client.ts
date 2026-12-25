// Hugging Face Hub client. Consumed fields are recorded in
// docs/provider-dependencies.md; bad rows are skipped, missing optionals are null.
import type { HFSearchHit, QuantOption } from '../../shared/model-manager-types';
import { groupQuantOptions } from './quant-parser';

const API = 'https://huggingface.co/api';
const FETCH_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status?: number; json: () => Promise<any> }>;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 429 and 5xx are transient; a 404 is permanent.
function isRetryableStatus(status?: number): boolean {
  return status === 429 || (status ?? 0) >= 500;
}

// Task labels that are not chat models. A DENY list on purpose: many chat GGUFs
// carry no label at all, so unlabelled pages are kept.
const NOT_CHAT_TASKS: ReadonlySet<string> = new Set([
  'automatic-speech-recognition', 'text-to-speech', 'text-to-audio', 'audio-to-audio',
  'audio-classification', 'voice-activity-detection',
  'text-to-image', 'image-to-image', 'image-to-video', 'text-to-video', 'video-to-video',
  'image-text-to-video', 'unconditional-image-generation', 'image-classification',
  'image-segmentation', 'object-detection', 'depth-estimation',
  'feature-extraction', 'sentence-similarity', 'text-classification',
  'zero-shot-classification', 'token-classification', 'fill-mask', 'text-ranking',
]);

export function hfResolveUrl(repo: string, filePath: string): string {
  // Encode per segment so subfolders survive.
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  return `https://huggingface.co/${repo}/resolve/main/${encodedPath}`;
}

export class HfClient {
  private maxAttempts: number;
  private retryDelayMs: number;

  constructor(
    private fetchImpl: FetchLike = fetch as any,
    // Test seam.
    opts: { maxAttempts?: number; retryDelayMs?: number } = {},
  ) {
    this.maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
    this.retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  }

  // Retry with jittered backoff: the panel's parallel lookups often hit transient
  // failures. Each attempt needs a FRESH timeout signal.
  private async fetchWithRetry(url: string): Promise<{ ok: boolean; status?: number; json: () => Promise<any> }> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!res.ok && isRetryableStatus(res.status) && attempt < this.maxAttempts) {
          await sleep(this.retryDelayMs * attempt * (1 + Math.random()));
          continue;
        }
        return res; // ok, or permanent: the caller maps it
      } catch (e) {
        lastErr = e; // network flake: retry
        if (attempt < this.maxAttempts) {
          await sleep(this.retryDelayMs * attempt * (1 + Math.random()));
          continue;
        }
      }
    }
    throw lastErr ?? new Error('Hugging Face is not reachable right now — try again in a moment.');
  }

  async search(query: string): Promise<HFSearchHit[]> {
    const url = `${API}/models?search=${encodeURIComponent(query)}&filter=gguf&sort=downloads&limit=30`;
    const res = await this.fetchWithRetry(url);
    if (!res.ok) throw new Error('Hugging Face search is not reachable right now — try again in a moment.');
    const rows = await res.json();
    const out: HFSearchHit[] = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row?.id !== 'string') continue; // skip malformed
      if (typeof row.pipeline_tag === 'string' && NOT_CHAT_TASKS.has(row.pipeline_tag)) continue;
      out.push({
        repo: row.id,
        downloads: typeof row.downloads === 'number' ? row.downloads : 0,
        likes: typeof row.likes === 'number' ? row.likes : 0,
      });
    }
    return out;
  }

  /** recursive=true is required (unsloth uses subfolders). Known gap: only the first
   *  page is read, and a backfill makes a short read a lasting record. */
  async quantOptions(repo: string): Promise<QuantOption[]> {
    const url = `${API}/models/${repo}/tree/main?recursive=true`;
    const res = await this.fetchWithRetry(url);
    if (!res.ok) throw new Error("Could not list this model's files on Hugging Face — try again in a moment.");
    const rows = await res.json();
    const files = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.type !== 'file' || typeof row?.path !== 'string' || typeof row?.size !== 'number') continue;
      files.push({
        path: row.path,
        size: row.size,
        // lfs.oid is the sha256; non-LFS files have none and skip verification.
        sha256: typeof row?.lfs?.oid === 'string' && /^[0-9a-f]{64}$/.test(row.lfs.oid) ? row.lfs.oid : null,
      });
    }
    return groupQuantOptions(files);
  }
}
