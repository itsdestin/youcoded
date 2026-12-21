// Repeated-tool-call guard (recovery piece, 2026-12-18; ported from Hermes
// https://github.com/NousResearch/hermes-agent/blob/main/agent/tool_guardrails.py). Pure: the tool loop keeps the window, this judges it.
//
// BEFORE: the third identical call in a row raised a "keep repeating?" question to the
// person (or, with nobody to ask, failed the call), and a loop that ALTERNATED calls
// (read A, read B, read A, read B ...) was never noticed at all.
// NOW:
//  - at the profile's threshold (3 for cloud models, 2 for small local ones) of the same call
//    in a row, or three full rounds of a cycle of 2-4 different calls, the call is NOT run
//    again and its RESULT carries a steering note telling the model to change approach.
//    The turn goes on: a model that is told usually stops, which a question card never taught it.
//  - if it keeps going anyway (twice the threshold, or six rounds of a cycle) the old person
//    question is the backstop, so a model that ignores every note still cannot spin forever
//    (a helper has no step limit to stop it).
// WHY the window is the caller's array (not owned here): runOneTool already shares one array per
// turn across a step's parallel calls, and its bookkeeping must stay synchronous.

/** Longest cycle of different calls looked for (Hermes: "cycles of up to 4"). */
const MAX_CYCLE_LENGTH = 4;
/** Full rounds of a cycle before the steering note. A cycle of 2 needs 6 calls. */
const CYCLE_ROUNDS_TO_STEER = 3;
const CYCLE_ROUNDS_TO_ASK = 6;
/** The window never needs more than the longest cycle seen the most times. */
const LOOP_WINDOW = MAX_CYCLE_LENGTH * CYCLE_ROUNDS_TO_ASK;

export type LoopVerdict =
  | { kind: 'ok' }
  | { kind: 'steer'; text: string }
  | { kind: 'ask' };

function nameOf(sig: string): string { const i = sig.indexOf(':'); return i < 0 ? sig : sig.slice(0, i); }

/** How many times the newest call has now been made in a row. */
function trailingRun(window: readonly string[]): number {
  let n = 0;
  for (let i = window.length - 1; i >= 0 && window[i] === window[window.length - 1]; i--) n++;
  return n;
}

/** The best full-round count of any cycle (length 2..4, at least two different calls) ending at the newest call. */
function cycleRounds(window: readonly string[]): { length: number; rounds: number } | null {
  let best: { length: number; rounds: number } | null = null;
  for (let len = 2; len <= MAX_CYCLE_LENGTH; len++) {
    if (window.length < len * 2) continue;
    const block = window.slice(-len);
    if (new Set(block).size < 2) continue;   // one call over and over is the identical-call case
    let rounds = 1;
    while (window.length >= (rounds + 1) * len) {
      const prev = window.slice(window.length - (rounds + 1) * len, window.length - rounds * len);
      if (!prev.every((s, i) => s === block[i])) break;
      rounds++;
    }
    if (rounds >= 2 && (!best || rounds * len > best.rounds * best.length)) best = { length: len, rounds };
  }
  return best;
}

/** Record `sig` in `window` (capped) and judge it. `threshold` = the profile's identical-call count. */
export function judgeToolCall(window: string[], sig: string, threshold: number): LoopVerdict {
  window.push(sig);
  while (window.length > Math.max(LOOP_WINDOW, threshold * 2)) window.shift();
  const run = trailingRun(window);
  if (run >= threshold * 2) return { kind: 'ask' };
  if (run >= threshold) {
    return { kind: 'steer', text:
      `Not run: this exact ${nameOf(sig)} call has now been made ${run} times in a row, and it will give the same result again. `
      + 'Change your approach, or if you already have what you need, answer the user.' };
  }
  const cycle = cycleRounds(window);
  if (cycle && cycle.rounds >= CYCLE_ROUNDS_TO_ASK) return { kind: 'ask' };
  if (cycle && cycle.rounds >= CYCLE_ROUNDS_TO_STEER) {
    const names = window.slice(-cycle.length).map(nameOf).join(', then ');
    return { kind: 'steer', text:
      `Not run: you are going round in a circle (${names}), ${cycle.rounds} times with the same inputs, and going round again will not give anything new. `
      + 'Try something different, or if you already have what you need, answer the user.' };
  }
  return { kind: 'ok' };
}
