// Does prefix reuse survive PARALLEL requests, which land in separate slots? Times a cold request and
// two waves of N sharing a prefix (timings.prompt_n). Launch llama-server first without --parallel
// (it changes the KV pool; docs/engine-dependencies.md).
//   node test-engine/probe-prefix-fanout.mjs <baseURL> <modelId> [N=4]
const [base, model, nArg] = process.argv.slice(2);
if (!base || !model) { console.error('usage: probe-prefix-fanout.mjs <baseURL> <modelId> [N]'); process.exit(2); }
const N = Number(nArg ?? 4);
if (!Number.isInteger(N) || N < 1) { console.error(`usage: N must be a positive integer, got "${nArg}"`); process.exit(2); }

// Same filler construction as probe-prefix-cache.mjs so the two probes measure
// the same prefix size; the server's `prompt_n` is the ground truth.
function buildPrefix(seed, approxTokens = 2000) {
  const sentence = `Seed ${seed}: the quarterly engineering review covers parallel workstream coordination, specialist dispatch discipline, and prefix-sharing across simultaneous child requests handled by the router. `;
  const repeats = Math.ceil(approxTokens / 33);
  return Array.from({ length: repeats }, (_, i) => `[${seed}-${i}] ${sentence}`).join('');
}
const PREFIX = buildPrefix('P');

// One request path for every row (review F3: the cold request used to be a copy of this
// without the HTTP check, so an error body became a confident wrong verdict).
async function chat(userContent, systemPrefix = PREFIX) {
  const start = performance.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: systemPrefix }, { role: 'user', content: userContent }],
      max_tokens: 8,
      temperature: 0,
    }),
  });
  const wall = performance.now() - start;
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  const t = json.timings ?? {};
  return { wall, promptN: t.prompt_n ?? null, promptMs: t.prompt_ms ?? null, cacheN: t.cache_n ?? null };
}

function row(label, r) {
  const pn = r.promptN == null ? '   n/a' : String(r.promptN).padStart(6);
  const cn = r.cacheN == null ? '   n/a' : String(r.cacheN).padStart(6);
  const pm = r.promptMs == null ? '     n/a' : r.promptMs.toFixed(0).padStart(8);
  console.log(` ${label.padEnd(14)} | ${pn} | ${cn} | ${pm} | ${r.wall.toFixed(0).padStart(7)}`);
}

(async () => {
  console.log(`probe-prefix-fanout: ${model} @ ${base}, N=${N}`);
  // Warm-up pays the model load AND loads P into one slot (it uses P). So the
  // table's cold baseline below uses a never-seen prefix variant instead.
  await chat('warm-up: reply with one word.');

  console.log('\n request        | prompt_n | cache_n | prompt_ms | wall_ms');
  console.log('----------------|----------|---------|-----------|--------');
  const cold = await chat('one word.', buildPrefix('COLD'));
  row('cold (new P)', cold);

  const wave1 = await Promise.all(Array.from({ length: N }, (_, i) => chat(`Child ${i + 1}: reply with the number ${i + 1} only.`)));
  wave1.forEach((r, i) => row(`wave1 child ${i + 1}`, r));

  const wave2 = await Promise.all(Array.from({ length: N }, (_, i) => chat(`Child ${i + 1} again: reply with the number ${i + 1} only.`)));
  wave2.forEach((r, i) => row(`wave2 child ${i + 1}`, r));

  // Review F4: a build that omits `timings` must not produce a verdict at all — the old
  // `?? 0` / `?? 1` fallbacks turned "no data" into "reuse survives" or "no reuse".
  if ([cold, ...wave1, ...wave2].some((r) => r.promptN == null)) {
    console.error('\nNO VERDICT: this build did not report timings.prompt_n on every request; the table above is all the evidence there is.');
    process.exit(1);
  }
  const avg = (rs, k) => rs.reduce((a, r) => a + (r[k] ?? 0), 0) / rs.length;
  const coldN = cold.promptN;
  const w1 = avg(wave1, 'promptN'), w2 = avg(wave2, 'promptN');
  const w1ms = avg(wave1, 'promptMs'), w2ms = avg(wave2, 'promptMs');
  console.log(`\ncold prefill: ${coldN} tokens in ${(cold.promptMs ?? 0).toFixed(0)} ms`);
  console.log(`wave 1 (fan-out) avg prefill: ${w1.toFixed(0)} tokens (${((w1 / coldN) * 100).toFixed(0)}% of cold) in ${w1ms.toFixed(0)} ms`);
  console.log(`wave 2 (steady)  avg prefill: ${w2.toFixed(0)} tokens (${((w2 / coldN) * 100).toFixed(0)}% of cold) in ${w2ms.toFixed(0)} ms`);
  // Three tiers: a plain "<50%" would hide half the children paying a full prefill.
  const r1 = w1 / coldN, r2 = w2 / coldN;
  const verdict = r1 < 0.25 ? 'REUSE SURVIVES FAN-OUT (first wave already cheap)'
    : r1 < 0.75 && r2 < 0.25 ? 'PARTIAL: the first fan-out of a new prefix pays full prefill on some children; later waves reuse'
    : r2 < 0.25 ? 'REUSE ONLY AFTER EVERY SLOT HAS SEEN THE PREFIX ONCE (first fan-out pays full prefill)'
    : 'NO REUSE ACROSS SLOTS';
  console.log(`\nVERDICT: ${verdict}`);
})().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
