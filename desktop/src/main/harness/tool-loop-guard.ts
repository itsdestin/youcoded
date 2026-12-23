// Repeated-tool-call guard (pure). At the profile's threshold of identical calls, or three rounds of a
// 2-4 call cycle, the call is not run and its result tells the model to change approach; at twice that
// the user is asked, as a backstop (a helper has no step limit). The window is the caller's array,
// shared per turn across parallel calls.

const MAX_CYCLE_LENGTH = 4;
// A cycle of 2 needs 6 calls.
const CYCLE_ROUNDS_TO_STEER = 3;
const CYCLE_ROUNDS_TO_ASK = 6;
// Longest cycle seen the most times.
const LOOP_WINDOW = MAX_CYCLE_LENGTH * CYCLE_ROUNDS_TO_ASK;

export type LoopVerdict =
  | { kind: 'ok' }
  | { kind: 'steer'; text: string }
  | { kind: 'ask' };

function nameOf(sig: string): string { const i = sig.indexOf(':'); return i < 0 ? sig : sig.slice(0, i); }

function trailingRun(window: readonly string[]): number {
  let n = 0;
  for (let i = window.length - 1; i >= 0 && window[i] === window[window.length - 1]; i--) n++;
  return n;
}

// Most full rounds of any 2-4 cycle ending at the newest call.
function cycleRounds(window: readonly string[]): { length: number; rounds: number } | null {
  let best: { length: number; rounds: number } | null = null;
  for (let len = 2; len <= MAX_CYCLE_LENGTH; len++) {
    if (window.length < len * 2) continue;
    const block = window.slice(-len);
    if (new Set(block).size < 2) continue;   // that is the identical-call case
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

// `threshold` = the profile's identical-call count.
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
