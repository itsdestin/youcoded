// Pure PTY-buffer classifier for the chat-view attention banner.
//
// Signals: the spinner glyph rotating, or a paren-wrapped seconds counter advancing (a second signal that survives
// CC changing its glyphs or verb). Same glyph for ≥30s and no counter advance ⇒ thinking-stalled; no spinner ⇒ unknown
// (the hook maps it to 'ok' until its 20s no-spinner escalation, which a ticking counter also holds off).
// Session death and permission prompts are detected elsewhere.
//
// Patterns depend on Claude Code's terminal visuals (cc-dependencies.md "PTY spinner regex");
// check them with test-conpty/test-attention-states.mjs when the CLI changes.

export type BufferClass =
  | 'thinking-active'   // Spinner glyph rotating OR seconds counter advancing
  | 'thinking-stalled'  // Spinner glyph unchanged ≥ 30s AND counter not advancing
  | 'unknown';          // No spinner found — upstream maps this to 'ok'

export interface ClassifierContext {
  /** Last ~40 visible lines of the PTY buffer, ANSI-stripped. */
  bufferTail: string[];
  /** Glyph from the prior classifier tick (null if first tick / no spinner). */
  previousSpinnerGlyph: string | null;
  /** Wall-clock seconds since previousSpinnerGlyph was last observed CHANGING. */
  secondsSincePreviousGlyph: number;
  /**
   * Seconds (Nm * 60 + Ns) of the highest CC counter in the previous tick, or null. Lets the classifier detect
   * the counter advancing across ticks.
   */
  previousCounterSeconds: number | null;
}

export interface ClassifierResult {
  class: BufferClass;
  /** The leading glyph captured by SPINNER_RE (null if no spinner). */
  spinnerGlyph: string | null;
  /**
   * Highest seconds value in any paren-wrapped CC counter this tick ("(1m 52s · ↓ 3.0k tokens)" → 112), or null.
   * The hook feeds it back as previousCounterSeconds.
   */
  counterSeconds: number | null;
}

// Claude Code thinking spinner: rotating glyph + gerund + ellipsis.
// ^ anchor: real spinner lines have the glyph at column 0; bullets, echoed prompts and "● ✻ Pondering…" in replies don't.
// The gerund allows spaces and +/- ("Installing + verifying on device…") and must start with a letter. It stops at
// `…`, so suffixed "(… · 3s · …)" lines match too. The glyph set comes from real CC traces; a new frame is silently
// missed (COUNTER_RE is the fallback). Exported for test-conpty/test-attention-false-match.mjs.
/** @public (test-conpty/test-attention-false-match.mjs) */
export const SPINNER_RE = /^([✻✽✢✳✶*⏺◉·])\s+[A-Za-z][A-Za-z +\-]*…/;

// Paren-wrapped seconds counter: "(7s · …)", "(1m 52s · …)", "(running stop hook · 3s · …)". Group 1 minutes
// (optional), group 2 seconds. The parentheses keep prose like "5s ago" from matching.
const COUNTER_RE = /\([^)]*?(?:(\d+)m\s+)?(\d+)s\b[^)]*\)/;

/** Extract the highest seconds value from any line in the buffer tail. */
function extractCounterSeconds(tail: string[]): number | null {
  let max: number | null = null;
  for (const line of tail) {
    // Use matchAll over the line so multiple counters on one line are seen.
    const re = new RegExp(COUNTER_RE.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const minutes = m[1] ? parseInt(m[1], 10) : 0;
      const seconds = parseInt(m[2], 10);
      const total = minutes * 60 + seconds;
      if (max === null || total > max) max = total;
    }
  }
  return max;
}

/**
 * Classify the tail of a terminal buffer. Pure: same input ⇒ same output.
 * No DOM, no timers, no side effects — easy to unit-test from fixtures.
 */
export function classifyBuffer(ctx: ClassifierContext): ClassifierResult {
  const tail = ctx.bufferTail;
  if (tail.length === 0) {
    return { class: 'unknown', spinnerGlyph: null, counterSeconds: null };
  }

  // Back-to-front over the whole tail: CC often renders the spinner a few lines above the end; the latest wins.
  let glyph: string | null = null;
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i].match(SPINNER_RE);
    if (m) { glyph = m[1]; break; }
  }

  const counterSeconds = extractCounterSeconds(tail);

  // Counter advanced: CC is rendering, whether or not the spinner regex matched.
  const counterAdvanced =
    counterSeconds !== null &&
    ctx.previousCounterSeconds !== null &&
    counterSeconds > ctx.previousCounterSeconds;

  if (glyph === null) {
    if (counterAdvanced) {
      // No spinner glyph this tick, but the counter ticked up — still active.
      return { class: 'thinking-active', spinnerGlyph: null, counterSeconds };
    }
    return { class: 'unknown', spinnerGlyph: null, counterSeconds };
  }

  // Spinner visible: active vs. stalled by glyph rotation, or counter advance.
  const prev = ctx.previousSpinnerGlyph;
  if (prev === null) {
    // First observation — give Claude the benefit of the doubt.
    return { class: 'thinking-active', spinnerGlyph: glyph, counterSeconds };
  }
  if (glyph !== prev) {
    return { class: 'thinking-active', spinnerGlyph: glyph, counterSeconds };
  }
  // Glyph unchanged. CC holds one glyph for 10–20s in silent thinking, so a shorter threshold false-fires; an
  // advancing counter also means not stalled. If CC changes its cadence, re-run the harness and adjust here.
  if (ctx.secondsSincePreviousGlyph >= 30 && !counterAdvanced) {
    return { class: 'thinking-stalled', spinnerGlyph: glyph, counterSeconds };
  }
  return { class: 'thinking-active', spinnerGlyph: glyph, counterSeconds };
}
