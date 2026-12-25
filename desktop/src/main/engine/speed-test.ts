// The fixed task the speed test sends. Everything that could vary between two runs is pinned, so the numbers
// differ only because the settings do.

const PARTS = ['hinge', 'valve', 'gasket', 'spindle', 'bracket', 'washer', 'bearing', 'coupling'];
const PLACES = ['north shelf', 'loading bay', 'blue cabinet', 'upper rack', 'cold room', 'front counter'];

// About 1,200 tokens: long enough that the reading rate means something.
const PROMPT = `Here is a workshop stock list.\n${Array.from({ length: 48 }, (_, i) =>
  `Item ${i + 1}: a ${PARTS[i % PARTS.length]} of size ${(i * 7) % 29 + 3}, kept on the ${PLACES[i % PLACES.length]}, `
  + `with ${(i * 13) % 41 + 2} left and a reorder point of ${(i * 5) % 11 + 4}.`).join('\n')}
\nWrite a detailed report of at least 300 words: group the items by where they are kept and say which need reordering.`;

/** `nonce` opens the prompt, so no earlier reading of it can be reused. A run is sent twice: the first is
 *  not timed, because a cold engine reads several times slower. */
export function speedTestRequest(nonce: string, maxTokens = 200) {
  return {
    messages: [{ role: 'user', content: `Stock take ${nonce}. ${PROMPT}` }],
    max_tokens: maxTokens,
    temperature: 0,
    seed: 1,
    cache_prompt: false,
    stream: false,
  };
}

/** The engine's own rates; a missing one is null, never worked out here. */
export function readSpeedTimings(body: string): { readPerSecond: number | null; writePerSecond: number | null } {
  let timings: Record<string, unknown> | undefined;
  try { timings = (JSON.parse(body) as { timings?: Record<string, unknown> }).timings; } catch { /* no rates */ } // benign: an unreadable body is a result with no rates
  const rate = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  return { readPerSecond: rate(timings?.prompt_per_second), writePerSecond: rate(timings?.predicted_per_second) };
}

/** Resident memory is the model's footprint only when it runs on the processor. A graphics build keeps the
 *  weights outside it (0.16 GB resident for a 31 GB model), and what stays mapped varies run to run. */
export function wholeModelBytes(rss: number | undefined, fileBytes: number | null, onGraphicsChip: boolean): number | null {
  if (onGraphicsChip || rss === undefined || fileBytes === null) return null;
  return rss >= fileBytes * 0.9 ? rss : null;
}
