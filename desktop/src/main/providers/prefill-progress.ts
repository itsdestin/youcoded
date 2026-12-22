// Live prefill progress from llama.cpp: with `return_progress: true` it streams
// {total, cache, processed, time_ms} while processing the prompt. @ai-sdk/openai-compatible discards the field with no
// hook, so a wrapped `fetch` tees the response body and parses one branch.

import type { ReplyTimings } from '../../shared/engine-types';

/** One progress reading, exactly as llama-server reports it. */
export interface PrefillProgress {
  /** Prompt tokens that must be processed in total. */
  total: number;
  /** Of those, how many were served from the KV cache (free). */
  cache: number;
  /** How many have been processed so far. */
  processed: number;
  /** Milliseconds elapsed processing them. */
  timeMs: number;
}

/** Progress plus a projected remaining time, when one can be computed. */
export interface PrefillProgressReport extends PrefillProgress {
  /** Tokens of real work in THIS step: total minus the cached prefix. */
  newTotal: number;
  /** How many of `newTotal` are done. */
  newProcessed: number;
  /** 0..1 across the NEW work — not the whole prompt. */
  fraction: number;
  /**
   * Projected milliseconds remaining, or null. Coarse and runs OPTIMISTIC (prefill slows as
   * context grows): round it before showing it.
   */
  etaMs: number | null;
}

/** `prev`: the previous reading of the SAME stream, for the latest batch's rate. */
export function toReport(p: PrefillProgress, prev?: PrefillProgress | null): PrefillProgressReport {
  // Measure this step's work, not the whole prompt: with a large cache, a percentage of
  // `total` reads "almost done" before any work.
  const newTotal = Math.max(0, p.total - p.cache);

  // `processed` counts cached tokens too, so subtract the cache. The other branch guards a
  // build that changes this.
  const rawNew = p.processed >= p.cache ? p.processed - p.cache : p.processed;
  const newProcessed = Math.max(0, Math.min(newTotal, rawNew));

  // A fully cached prompt has no work to do, so it is complete — not 0/0.
  const fraction = newTotal > 0 ? Math.min(1, newProcessed / newTotal) : 1;
  // Rate over NEW work only; cached tokens would inflate it.
  const avgRate = p.timeMs > 0 && newProcessed > 0 ? newProcessed / p.timeMs : null;
  // Each batch costs more than the last, so the average promises too early a finish. Use the
  // SLOWER of average and latest batch.
  const sameStream = prev != null && prev.total === p.total && prev.cache === p.cache
    && p.processed > prev.processed && p.timeMs > prev.timeMs;
  const batchRate = sameStream ? (p.processed - prev!.processed) / (p.timeMs - prev!.timeMs) : null;
  const rate = avgRate != null && batchRate != null ? Math.min(avgRate, batchRate) : avgRate;
  const remaining = Math.max(0, newTotal - newProcessed);
  return { ...p, newTotal, newProcessed, fraction, etaMs: rate ? Math.round(remaining / rate) : null };
}

/** Pull a progress reading out of one parsed SSE payload, if it carries one. */
export function parseProgressChunk(json: unknown): PrefillProgress | null {
  const pp = (json as any)?.prompt_progress;
  if (!pp || typeof pp !== 'object') return null;
  const total = Number(pp.total);
  const processed = Number(pp.processed);
  // A reading with no total tells us nothing and would divide by zero downstream.
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(processed)) return null;
  return {
    total,
    processed,
    cache: Number.isFinite(Number(pp.cache)) ? Number(pp.cache) : 0,
    timeMs: Number.isFinite(Number(pp.time_ms)) ? Number(pp.time_ms) : 0,
  };
}

/**
 * The reply speed from llama-server's `timings` block, on the usage or finish_reason frame.
 * A rate must be finite and positive (a cached prompt gives 0); a bad rate drops only its own
 * number.
 */
export function parseTimingsChunk(json: unknown): ReplyTimings | null {
  const t = (json as any)?.timings;
  if (!t || typeof t !== 'object') return null;
  const rate = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const promptPerSecond = rate(t.prompt_per_second);
  const generatePerSecond = rate(t.predicted_per_second);
  if (promptPerSecond === undefined && generatePerSecond === undefined) return null;
  return { promptPerSecond, generatePerSecond };
}

/**
 * Scan a COPY of the SSE body for readings. Anything not understood is skipped silently: it
 * must never surface as a failed turn.
 */
export async function scanPrefillProgress(
  body: ReadableStream<Uint8Array>,
  onProgress?: (p: PrefillProgress) => void,
  /** Called once when a completion stream ends cleanly (`null` = no timings). Never for a
   *  non-completion body or an aborted stream, so a good reading is not blanked. */
  onReply?: (t: ReplyTimings | null) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawCompletionFrame = false;
  let timings: ReplyTimings | null = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // SSE frames are newline-delimited; keep the trailing partial line.
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const progress = parseProgressChunk(json);
          if (progress) onProgress?.(progress);
          // Marks a completion stream, apart from other bodies on the same fetch.
          if ((json as any)?.object === 'chat.completion.chunk') sawCompletionFrame = true;
          // Keep the LAST reading.
          const t = parseTimingsChunk(json);
          if (t) timings = t;
        } catch {
          // Unknown shape: skip.
        }
      }
    }
    // `null` clears the card's speed line rather than leaving an old number.
    if (sawCompletionFrame) onReply?.(timings);
  } catch {
    // Aborted: the SDK's branch reports it; no onReply.
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

/** A fetch with identical semantics that reports progress and speed from a tee'd copy of the body. */
export function withPrefillProgress(
  base: typeof fetch,
  onProgress?: (p: PrefillProgress) => void,
  onReply?: (t: ReplyTimings | null) => void,
): typeof fetch {
  // Nobody listening: no tee.
  if (!onProgress && !onReply) return base;
  return async (input: any, init?: any) => {
    const res = await base(input, init);
    // Non-streaming replies (errors, /models) have nothing to watch.
    if (!res.body || !res.ok) return res;
    const [forSdk, forUs] = res.body.tee();
    // Fire-and-forget: the SDK's branch must never wait on ours.
    void scanPrefillProgress(forUs, onProgress, onReply);
    return new Response(forSdk, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}
