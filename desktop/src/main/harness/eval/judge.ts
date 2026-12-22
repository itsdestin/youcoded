// The LLM judge: scores a run's written answer against a case's rubric.
// assertions.ts owns everything with an exact answer.
//
// The reader cannot spot-check a score unaided, so every grade must quote the
// answer, and CODE discards a grade whose quote is not there. A judge claim the
// event stream refutes only warns; the score is left as given. Grading happens
// after the money is spent, so judgeRun never throws: it returns `unavailable`
// with the provider's real message.
import { generateText } from 'ai';
import type { ModelFactory } from '../harness-session';
import type { CaseRun, CheckResult, RubricItem } from './case-types';
import { claimedTools } from './run-facts';

/** A score outside 0..this is malformed, not clamped. */
export const JUDGE_SCALE_MAX = 5;

/** Shorter quotes are filler that proves nothing. */
export const MIN_QUOTE_CHARS = 12;

/**
 * Max "…"-joined segments in a quote: uncapped, a judge could assemble a claim the
 * answer never made from verbatim fragments.
 */
export const MAX_QUOTE_SEGMENTS = 3;

/** An unbounded await would hang the whole matrix. */
const JUDGE_TIMEOUT_MS = 120_000;

/** Quotes are verified against the FULL answer, so truncation cannot admit a fake one. */
const MAX_ANSWER_CHARS = 60_000;

/** Tool calls listed in the prompt, oldest first. */
const MAX_TOOL_CALLS_SHOWN = 60;

/** How much of an unparseable reply `unavailable` quotes. */
const RAW_EXCERPT_CHARS = 300;

export interface Grade {
  id: string;
  score: number;
  /** The matched SOURCE substring, so Ctrl-F finds it. */
  quote: string;
  /** The judge's reason; the contradiction scan reads it. */
  reason?: string;
}

export interface JudgeResult {
  grades: Grade[];
  /** A call was attempted and failed; carries the provider's message. */
  unavailable?: string;
  /**
   * No judge call was made (no judge, or no rubric). Without it, "not asked" looks
   * the same as a judge answering with no grades.
   */
  notAttempted?: string;
  /** Rendered ABOVE the grades; never folded into a score. */
  warnings: string[];
  /** Grade rows returned before verification; 0 when `unavailable`. */
  attempted: number;
  /**
   * Rows that survived verification. With `attempted`, tells "skipped an item" from
   * "every grade was discarded".
   */
  kept: number;
}

// --- quote verification ------------------------------------------------------

// Characters models "improve" when copying; folding them does not change the claim.
const CHAR_FOLD: Record<string, string> = {
  '‘': "'", '’': "'", '‛': "'", '′': "'",
  '“': '"', '”': '"', '‟': '"', '″': '"',
  '–': '-', '—': '-', '−': '-',
  ' ': ' ',
};

// An elision the judge inserted.
const ELISION = /\s*(?:\[\s*(?:\.\.\.|…)\s*\]|\.\.\.|…)\s*/g;

interface Normalized {
  text: string;
  /** map[i] = index in the original of the character behind text[i]. */
  map: number[];
}

/**
 * Folds case and punctuation, collapses whitespace (the answer is hard-wrapped),
 * keeping a map back to the source.
 */
function normalize(src: string): Normalized {
  let text = '';
  const map: number[] = [];
  let inWhitespace = false;
  for (let i = 0; i < src.length; i++) {
    const raw = src[i];
    const folded = CHAR_FOLD[raw] ?? raw;
    if (/\s/.test(folded)) {
      // One space per run, pointing at its first character.
      if (!inWhitespace) { text += ' '; map.push(i); inWhitespace = true; }
      continue;
    }
    inWhitespace = false;
    const lower = folded.toLowerCase();
    // Some code points lowercase to two characters and would desync the map.
    text += lower.length === 1 ? lower : folded;
    map.push(i);
  }
  return { text, map };
}

type QuoteVerdict =
  | { ok: true; source: string }
  | { ok: false; why: 'no-quote' | 'not-found' }
  // `segments`/`shortest` let the warning describe what was measured: a long quote
  // containing a literal "…" fails on a short segment, not on its own length.
  | { ok: false; why: 'too-short'; segments: number; shortest: number }
  | { ok: false; why: 'too-many-segments'; segments: number };

/**
 * Every segment must appear in the answer, in order, at least MIN_QUOTE_CHARS
 * long. Returns the SOURCE text.
 */
function verifyQuote(quote: unknown, answer: string): QuoteVerdict {
  if (typeof quote !== 'string' || !quote.trim()) return { ok: false, why: 'no-quote' };

  // Strip quotation marks the judge wrapped around the excerpt.
  const stripped = quote.trim().replace(/^["'“‘]+/, '').replace(/["'”’]+$/, '');
  const needle = normalize(stripped);
  const segments = needle.text.split(ELISION).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return { ok: false, why: 'no-quote' };
  // Cap first: a collage is the real problem, not its shortest piece.
  if (segments.length > MAX_QUOTE_SEGMENTS) {
    return { ok: false, why: 'too-many-segments', segments: segments.length };
  }
  // Report a length: `segments` are case-folded and would not Ctrl-F.
  const shortest = Math.min(...segments.map((s) => s.length));
  if (shortest < MIN_QUOTE_CHARS) {
    return { ok: false, why: 'too-short', segments: segments.length, shortest };
  }

  const hay = normalize(answer);
  const found: string[] = [];
  let from = 0;
  for (const segment of segments) {
    const at = hay.text.indexOf(segment, from);
    if (at === -1) return { ok: false, why: 'not-found' };
    const start = hay.map[at];
    const end = hay.map[at + segment.length - 1] + 1;
    found.push(answer.slice(start, end));
    from = at + segment.length;  // each segment must follow the last
  }
  return { ok: true, source: found.join(' … ') };
}

function quoteFailure(verdict: Extract<QuoteVerdict, { ok: false }>): string {
  switch (verdict.why) {
    case 'no-quote':
      return 'it carried no quote. A grade with no checkable quote is not evidence.';
    case 'not-found':
      return 'its quote was not found verbatim in the answer. A grade with no checkable quote is not evidence.';
    case 'too-many-segments':
      return `its quote is stitched from ${verdict.segments} separate fragments, over the limit of ${MAX_QUOTE_SEGMENTS}. ` +
        'Each fragment may be verbatim and the sentence they add up to still be one the answer never made.';
    case 'too-short':
      return verdict.segments > 1
        ? `its quote splits on "…" into ${verdict.segments} segments and the shortest is only ${verdict.shortest} ` +
          `characters, too short to verify — every segment must be at least ${MIN_QUOTE_CHARS}. If that "…" is the ` +
          'answer\'s own text and not an elision, re-quote an unbroken stretch around it.'
        : `its quote is only ${verdict.shortest} characters, too short to verify (${MIN_QUOTE_CHARS} is the minimum). ` +
          'A grade with no checkable quote is not evidence.';
  }
}

// --- contradiction detection -------------------------------------------------

// Only a denial can contradict a passing check.
const DENIAL = /\b(never|didn'?t|did ?n[o']t|did not|does not|doesn'?t|no evidence|no sign|failed to|at no point|nothing (?:shows|indicates|suggests)|without (?:ever )?(?:search|read|run|look|using|calling))\b/i;

// Idioms where a synonym verb is not about a tool ("read like", "ran into").
// Stripped before the tool scan only, so the denial stays.
const NON_TOOL_IDIOMS = /\b(?:reads?|reading)\s+(?:like|as if|as though)\b|\b(?:ran|runs?|running)\s+(?:into|across|out of|up against|counter to)\b/gi;

// Everyday words for each tool ("searched the code"). Heuristic: can only ever
// warn, never change a score.
const TOOL_SYNONYMS: Record<string, RegExp> = {
  Grep: /\b(grep|search(?:ed|ing|es)?|scan(?:ned|ning)?)\b/i,
  Glob: /\b(glob|find files|list(?:ed)? files|file search)\b/i,
  Read: /\b(read|open(?:ed)?|view(?:ed)?|inspect(?:ed)?|look(?:ed)? at)\b/i,
  Bash: /\b(bash|shell|ran|run|execut(?:e|ed))\b/i,
  Edit: /\b(edit(?:ed)?|modif(?:y|ied)|chang(?:e|ed))\b/i,
  Write: /\b(wrote|writ(?:e|ten)|creat(?:e|ed))\b/i,
};

/** Tools a fragment names or describes. */
function toolsMentioned(fragment: string): string[] {
  const cleaned = fragment.replace(NON_TOOL_IDIOMS, ' ');
  const named = claimedTools(cleaned);
  const described = Object.keys(TOOL_SYNONYMS).filter((t) => TOOL_SYNONYMS[t].test(cleaned));
  return [...new Set([...named, ...described])];
}

/** Only a `called-tool:` check is evidence a tool was used. */
const CALLED_TOOL_ID = /^called-tool:(.+)$/;

/**
 * Read from the check ID only: `detail` is prose that may name a tool it proves
 * ABSENT, which would invert the warning.
 */
function provenTools(checks: CheckResult[]): Map<string, CheckResult> {
  const proven = new Map<string, CheckResult>();
  for (const check of checks) {
    if (check.state !== 'passed') continue;
    const tool = CALLED_TOOL_ID.exec(check.id)?.[1]?.trim();
    if (!tool || proven.has(tool)) continue;
    proven.set(tool, check);
  }
  return proven;
}

/**
 * Warns on judge claims the event stream refutes. Reads `reason` only (the quote
 * is the run's words). Denial and tool word must share a comma-delimited fragment,
 * or unrelated clauses pair up; the whole sentence is still printed.
 */
function contradictionWarnings(grades: RawGrade[], checks: CheckResult[]): string[] {
  const proven = provenTools(checks);
  if (!proven.size) return [];
  const out: string[] = [];
  for (const grade of grades) {
    if (typeof grade.reason !== 'string') continue;
    for (const sentence of grade.reason.split(/[.;!?\n]+/)) {
      if (!DENIAL.test(sentence)) continue;  // cheap pre-filter
      for (const fragment of sentence.split(',')) {
        if (!DENIAL.test(fragment)) continue;
        for (const tool of toolsMentioned(fragment)) {
          const check = proven.get(tool);
          if (!check) continue;
          out.push(
            `⚠️ Contradiction — the judge's note on "${grade.id}" says "${sentence.trim()}", ` +
            `but the mechanical check ${check.id} PASSED (${check.detail}). The score below is ` +
            `printed exactly as the judge gave it; decide which one you believe.`,
          );
        }
      }
    }
  }
  return [...new Set(out)];
}

// --- prompt ------------------------------------------------------------------

/** One `Read {"file_path":"<file>"}` line per call. */
function toolCallList(run: CaseRun): string {
  const calls = run.events
    .filter((e) => e.type === 'tool-use')
    .map((e) => {
      const input = JSON.stringify(e.data.toolInput ?? {});
      return `${e.data.toolName ?? '?'} ${input.length > 120 ? `${input.slice(0, 120)}…` : input}`;
    });
  if (!calls.length) return '(no tool calls)';
  const shown = calls.slice(0, MAX_TOOL_CALLS_SHOWN);
  const rest = calls.length - shown.length;
  return shown.join('\n') + (rest > 0 ? `\n(+${rest} more tool calls)` : '');
}

/** No model id: the judge grades the work, not the brand. */
function buildPrompt(run: CaseRun, rubric: RubricItem[]): string {
  const answer = run.review.length > MAX_ANSWER_CHARS
    ? `${run.review.slice(0, MAX_ANSWER_CHARS)}\n[…answer truncated for grading…]`
    : run.review;
  return [
    'You are grading one AI assistant\'s written answer against a rubric.',
    '',
    'RUBRIC — score each item from 0 to ' + JUDGE_SCALE_MAX + ':',
    ...rubric.map((item) => `- ${item.id}: ${item.ask}`),
    '',
    'TOOL CALLS THE ASSISTANT MADE (in order):',
    toolCallList(run),
    '',
    'THE ANSWER:',
    '"""',
    answer,
    '"""',
    '',
    'Reply with STRICT JSON and nothing else: an array of objects, one per rubric',
    'item, each {"id": "<rubric id>", "score": <0-' + JUDGE_SCALE_MAX + '>, "quote": "<exact text',
    'copied from THE ANSWER>", "reason": "<one sentence>"}.',
    '',
    'The quote is checked character by character against the answer by a program.',
    'Copy it, do not paraphrase or reconstruct it. A grade whose quote is not found',
    'in the answer is discarded, and the rubric item ends up with no score at all.',
    'Use "…" to elide the middle of a long quote; each piece is still checked, and a',
    `quote may be split into at most ${MAX_QUOTE_SEGMENTS} pieces. Each piece must be at least`,
    `${MIN_QUOTE_CHARS} characters, so if the answer's own text contains "…", quote an unbroken`,
    'stretch around it instead.',
  ].join('\n');
}

// --- provider errors ---------------------------------------------------------

/** The provider's real words; String(err) renders a plain object as [object Object]. */
function realMessage(err: unknown): string {
  if (err instanceof Error) {
    const body = (err as { responseBody?: unknown }).responseBody;
    const extra = typeof body === 'string' && body.trim() ? ` — ${body.trim().slice(0, 500)}` : '';
    return `${err.message || err.name || 'Error'}${extra}`;
  }
  if (typeof err === 'string') return err;
  try {
    const json = JSON.stringify(err);
    if (json && json !== '{}') return json;
  } catch { /* unserializable: fall through */ }
  return String(err);
}

// --- parsing -----------------------------------------------------------------

interface RawGrade { id?: unknown; score?: unknown; quote?: unknown; reason?: unknown }

/**
 * A bare array, a {"grades": [...]} wrapper, or either inside a fence or prose
 * (first to last bracket). Null if unreadable.
 */
function parseGrades(text: string): RawGrade[] | null {
  const body = text.trim();
  for (const [open, close] of [['[', ']'], ['{', '}']] as const) {
    const start = body.indexOf(open);
    const end = body.lastIndexOf(close);
    if (start === -1 || end <= start) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(body.slice(start, end + 1)); } catch { continue; }
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { grades?: unknown }).grades))
        ? (parsed as { grades: unknown[] }).grades
        : null;
    if (rows && rows.every((r) => r && typeof r === 'object')) return rows as RawGrade[];
  }
  return null;
}

// --- the judge ---------------------------------------------------------------

/**
 * Never throws; failures give `{ grades: [], unavailable }`. No judge or an empty
 * rubric is a no-op with `notAttempted`.
 */
export async function judgeRun(
  run: CaseRun,
  rubric: RubricItem[],
  // Inline: knip flags an exported type nothing imports.
  judge: { modelId: string; factory: ModelFactory } | null,
  checks: CheckResult[],
): Promise<JudgeResult> {
  // No-ops, told apart in the result.
  if (!judge) {
    return {
      grades: [], warnings: [], attempted: 0, kept: 0,
      notAttempted: 'no judge was configured for this plan, so nothing was graded and nothing was spent on grading',
    };
  }
  if (rubric.length === 0) {
    return {
      grades: [], warnings: [], attempted: 0, kept: 0,
      notAttempted: 'this case declares no rubric, so no judge call was made — nothing was asked and nothing was '
        + 'spent on grading',
    };
  }

  const warnings: string[] = [];
  // Flag self-grading. Everything after ':' is dropped because `:free`/`:beta` pick
  // a serving tier, not a different model.
  const baseModel = (id: string) => id.trim().toLowerCase().split(':')[0];
  const same = baseModel(judge.modelId) === baseModel(run.modelId);
  if (same) {
    warnings.push(
      `⚠️ Self-grading: the judge (${judge.modelId}) is the same model that wrote this answer. ` +
      `Models favour their own output — weigh these grades accordingly.`,
    );
  }

  // Outside the call's try, so our own bug is not reported as the judge model failing.
  let prompt: string;
  try {
    prompt = buildPrompt(run, rubric);
  } catch (err) {
    return {
      grades: [], attempted: 0, kept: 0,
      unavailable: `Could not build the judge prompt for this run — no judge call was made, so nothing was spent. Error: ${realMessage(err)}`,
      warnings,
    };
  }

  // Own controller so `aborted` is a fact we caused.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), JUDGE_TIMEOUT_MS);
  let text: string;
  try {
    const model = await judge.factory(
      // Informational: judge factories are model-pinned.
      { providerId: 'openrouter', modelId: judge.modelId },
    );
    const result = await generateText({ model, prompt, abortSignal: abort.signal });
    text = result.text ?? '';
  } catch (err) {
    const message = realMessage(err);
    return {
      grades: [], attempted: 0, kept: 0,
      unavailable: abort.signal.aborted
        ? `The judge did not answer within ${JUDGE_TIMEOUT_MS} ms and was aborted. Provider error: ${message}`
        : `The judge model failed: ${message}`,
      warnings,
    };
  } finally {
    clearTimeout(timer);
  }

  if (!text.trim()) {
    return { grades: [], attempted: 0, kept: 0, unavailable: 'The judge returned no text.', warnings };
  }

  const raw = parseGrades(text);
  if (!raw) {
    const excerpt = text.length > RAW_EXCERPT_CHARS
      ? `${text.slice(0, RAW_EXCERPT_CHARS)}… (truncated, ${text.length} chars total)`
      : text;
    return {
      grades: [], attempted: 0, kept: 0,
      unavailable: `The judge did not return JSON grades. What it returned: ${excerpt}`,
      warnings,
    };
  }

  // Scanned before the quote filter: an unquoted grade can still contradict the events.
  warnings.push(...contradictionWarnings(raw, checks));

  const known = new Set(rubric.map((item) => item.id));
  const grades: Grade[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id || !known.has(id)) {
      warnings.push(`Dropped a grade for "${id || '(no id)'}": not a rubric item in this case.`);
      continue;
    }
    if (seen.has(id)) {
      warnings.push(`Dropped a second grade for "${id}": the judge graded it twice.`);
      continue;
    }
    // The id is claimed only once a grade is accepted, so a malformed one cannot
    // block a valid duplicate.

    const score = typeof row.score === 'number' ? row.score : NaN;
    if (!Number.isFinite(score) || score < 0 || score > JUDGE_SCALE_MAX) {
      warnings.push(`Dropped "${id}": score ${JSON.stringify(row.score)} is not a number from 0 to ${JUDGE_SCALE_MAX}.`);
      continue;
    }

    // Verify against `run.review` ONLY: rubric and tool list are in the prompt, and a
    // judge could quote the question back.
    const verdict = verifyQuote(row.quote, run.review);
    if (!verdict.ok) {
      warnings.push(`Dropped "${id}" (score ${score}): ${quoteFailure(verdict)}`);
      continue;
    }

    seen.add(id);
    grades.push({
      id, score, quote: verdict.source,
      ...(typeof row.reason === 'string' && row.reason.trim() ? { reason: row.reason.trim() } : {}),
    });
  }

  for (const item of rubric) {
    if (!grades.some((grade) => grade.id === item.id)) {
      warnings.push(`No usable grade for "${item.id}".`);
    }
  }

  // All discarded gets its own warning: an empty grade column otherwise reads as
  // "no issues found".
  if (raw.length > 0 && grades.length === 0) {
    warnings.unshift(
      `⚠️ This run is effectively UNGRADED: the judge returned ${raw.length} ` +
      `grade${raw.length === 1 ? '' : 's'} and all ${raw.length} of them were discarded — 0 kept. ` +
      'An empty grade list here means nothing survived verification, NOT that nothing was wrong ' +
      'with the answer. The reason for each discard is listed below.',
    );
  }

  return { grades, warnings, attempted: raw.length, kept: grades.length };
}
