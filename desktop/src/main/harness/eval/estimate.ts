// Dollar cost of a matrix of eval cells BEFORE anything is spawned. Pure (no fs,
// network or clock). Nothing is spent without the owner seeing a figure, so every
// gap in the inputs is NAMED in the result, never priced as zero.

/** Dollars per MILLION tokens. */
export interface Price {
  inputPerM: number;
  outputPerM: number;
}

/**
 * The fields of matrix.ts's Cell an estimate needs. `caseId` lets a cell be priced
 * from a measurement of its exact task.
 */
export interface EstimatableCell {
  id: string;
  caseId: string;  // matrix.ts's Cell.caseId
  model: string;  // a ROSTER LABEL, not a model id
}

// ---------------------------------------------------------------------------
// Measured whole-BATTERY tokens per roster label (40-63 tool calls, ~20 min), so
// an upper bound for shorter cases. Hand-copied from gitignored transcripts in
// docs/active/investigations/harness-review-runs/; re-measure after a roster round.
// Input dominates the bill (the history is re-sent every step). Where rounds
// disagree take the LARGER, and keep early-stopped runs out of these tables
// (TRUNCATED_SAMPLES): under-predicting spends money nobody agreed to.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Measured tokens per (case, roster label) for the short prose cases, which the
// battery table over-prices ~8x (enough to stop someone running a cheap eval).
// MAX across samples, not mean: one agentic run's cost varies widely. A pair with
// no entry falls to the battery table and is reported in `batteryPriced`.
// ---------------------------------------------------------------------------

/** Checked before the whole-battery tables. */
export const MEASURED_CASE_TOKENS: Record<string, Record<string, { inputTokens: number; outputTokens: number }>> = {
  'config-investigation': {
    'Claude Opus 5': { inputTokens: 57_320, outputTokens: 3_961 }, // n=3  mean input 51,247  mean output 3,685
    'Qwen 3.8 Max': { inputTokens: 342_207, outputTokens: 4_415 }, // n=3  mean input 189,087  mean output 3,239 — wide spread, see note above
  },
  'options-proposal': {
    'Claude Opus 5': { inputTokens: 124_425, outputTokens: 7_386 }, // n=5  mean input 106,729  mean output 5,447
    'Qwen 3.8 Max': { inputTokens: 319_077, outputTokens: 6_099 }, // n=5  mean input 111,592  mean output 3,914
  },
  'port-bump': {
    'Claude Opus 5': { inputTokens: 70_908, outputTokens: 3_032 }, // n=3  mean input 64,578  mean output 2,280
    'Qwen 3.8 Max': { inputTokens: 62_640, outputTokens: 1_751 }, // n=3  mean input 58,885  mean output 1,472
  },
};

/** Whole-run OUTPUT tokens. TRUNCATED_SAMPLES labels are deliberately absent. */
export const MEASURED_OUTPUT_TOKENS: Record<string, number> = {
  'Claude Opus 5': 14_200,
  'Qwen 3.8 Max': 11_766,
  'Deepseek v4 flash 0731': 11_645,
  'GPT 5.6 Luna': 4_375,
  'Grok 4.5': 3_790,
  'Qwen 3.5 122B A10B': 3_773,
  'Qwen 3.6 35B A3B': 6_906,  // looped, then wrapped up
};

/** Whole-run INPUT tokens. Not derived from output by a ratio: it ranges 10x-206x. */
export const MEASURED_INPUT_TOKENS: Record<string, number> = {
  'Claude Opus 5': 620_813,
  'Deepseek v4 flash 0731': 565_321,
  'GPT 5.6 Luna': 255_319,
  'Grok 4.5': 125_690,
  'Qwen 3.5 122B A10B': 257_658,
  'Qwen 3.6 35B A3B': 1_419_716,  // a looping run: the reason --max-spend exists
  'Qwen 3.8 Max': 304_615,
};

/**
 * Labels whose only sample STOPPED EARLY. Not used for pricing (it would read low):
 * they get FALLBACK_*_TOKENS and are named in `unmeasured`. Kept for comparison.
 */
export const TRUNCATED_SAMPLES: Record<string, { inputTokens: number; outputTokens: number; why: string }> = {
  'Qwen 3.6 27B': {
    inputTokens: 29_987,
    outputTokens: 2_861,
    why: "2026-08-11: gave up after 7 tool calls and ended 'wrapped-up'. A measurement of how long it lasted, not of what the battery costs.",
  },
};

// Calibration: compare these rows with the billed cost each run prints
// (metrics.providerCostUsd).

/** For a model with no measurement: the worst measured row. */
export const FALLBACK_OUTPUT_TOKENS = Math.max(...Object.values(MEASURED_OUTPUT_TOKENS));
export const FALLBACK_INPUT_TOKENS = Math.max(...Object.values(MEASURED_INPUT_TOKENS));

export interface CellEstimate {
  cellId: string;
  model: string;
  /**
   * NULL, not 0, when there is no price: 0 is a real price for a free model and would
   * vanish into a sum.
   */
  usd: number | null;
}

export interface MatrixEstimate {
  perCell: CellEstimate[];
  /** Sum of priced cells; partial when `unpriced` is non-empty. */
  totalUsd: number;
  /** Roster labels with no price, deduplicated and sorted. */
  unpriced: string[];
  /** Labels estimated from FALLBACK_*_TOKENS. */
  unmeasured: string[];
  /**
   * "<caseId> / <model>" pairs priced from the battery table: not a measurement of
   * that case. `harness-battery` is excluded because that table does measure it.
   */
  batteryPriced: string[];
}

/**
 * Price a matrix. `prices` is keyed by ROSTER LABEL. No entry means `usd: null` and
 * a name in `unpriced`; a price of 0 is real. Tokens: MEASURED_CASE_TOKENS, then
 * the battery tables (`batteryPriced`), then FALLBACK (`unmeasured`).
 */
export function estimateCells(
  cells: EstimatableCell[],
  prices: Record<string, Price>,
): MatrixEstimate {
  const unpriced = new Set<string>();
  const unmeasured = new Set<string>();
  const batteryPriced = new Set<string>();
  const perCell: CellEstimate[] = [];
  let totalUsd = 0;

  for (const cell of cells) {
    // This output is what a human says yes to: fail on a mis-shaped cell.
    if (!cell || typeof cell.id !== 'string' || !cell.id) {
      throw new Error('estimateCells: every cell needs a non-empty string "id" (matrix.ts\'s Cell.id).');
    }
    if (typeof cell.caseId !== 'string' || !cell.caseId) {
      throw new Error(`estimateCells: cell "${cell.id}" has no "caseId" (matrix.ts's Cell.caseId).`);
    }
    if (typeof cell.model !== 'string' || !cell.model) {
      throw new Error(`estimateCells: cell "${cell.id}" has no "model" (a roster label).`);
    }

    // Tier 1: this exact case on this exact model.
    const caseSample = MEASURED_CASE_TOKENS[cell.caseId]?.[cell.model];
    // Tier 2: whole-battery tables.
    const batteryOutputTokens = MEASURED_OUTPUT_TOKENS[cell.model];
    const batteryInputTokens = MEASURED_INPUT_TOKENS[cell.model];

    // `unmeasured` means priced from an assumption, so an unpriced model is not added.
    const price = Object.prototype.hasOwnProperty.call(prices, cell.model) ? prices[cell.model] : undefined;
    if (!price) {
      unpriced.add(cell.model);
      perCell.push({ cellId: cell.id, model: cell.model, usd: null });
      continue;
    }

    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    if (caseSample) {
      inputTokens = caseSample.inputTokens;
      outputTokens = caseSample.outputTokens;
    } else if (batteryInputTokens !== undefined && batteryOutputTokens !== undefined) {
      inputTokens = batteryInputTokens;
      outputTokens = batteryOutputTokens;
      if (cell.caseId !== 'harness-battery') batteryPriced.add(`${cell.caseId} / ${cell.model}`);
    } else {
      unmeasured.add(cell.model);
    }

    const usd =
      ((inputTokens ?? FALLBACK_INPUT_TOKENS) / 1_000_000) * price.inputPerM
      + ((outputTokens ?? FALLBACK_OUTPUT_TOKENS) / 1_000_000) * price.outputPerM;
    perCell.push({ cellId: cell.id, model: cell.model, usd });
    totalUsd += usd;
  }

  return {
    perCell,
    totalUsd,
    unpriced: [...unpriced].sort(),
    unmeasured: [...unmeasured].sort(),
    batteryPriced: [...batteryPriced].sort(),
  };
}

/**
 * OpenRouter `/api/v1/models` body to Price entries keyed by MODEL ID. Live, never
 * hardcoded; a failed fetch leaves every model `unpriced`. Cache rates and
 * over-200k overrides are not modelled (--max-spend is the backstop). Malformed
 * entries are skipped so they surface as unpriced.
 * 
 * Only a number or non-empty string is accepted.
 */
function isNumeric(value: unknown): value is string | number {
  if (typeof value === 'number') return true;
  return typeof value === 'string' && value.trim() !== '';
}

export function parsePriceCatalog(body: unknown): Record<string, Price> {
  const out: Record<string, Price> = {};
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return out;
  for (const entry of data) {
    const model = entry as { id?: unknown; pricing?: { prompt?: unknown; completion?: unknown } };
    if (typeof model?.id !== 'string' || !model.id) continue;
    // USD per TOKEN as strings; converted to per-million. Type-check before Number():
    // null and '' both become 0, which looks like a free model.
    const rawIn = model.pricing?.prompt;
    const rawOut = model.pricing?.completion;
    if (!isNumeric(rawIn) || !isNumeric(rawOut)) continue;
    const inputPerM = Number(rawIn) * 1_000_000;
    const outputPerM = Number(rawOut) * 1_000_000;
    if (!Number.isFinite(inputPerM) || !Number.isFinite(outputPerM)) continue;
    if (inputPerM < 0 || outputPerM < 0) continue;
    out[model.id] = { inputPerM, outputPerM };
  }
  return out;
}

/** What grading adds: a second paid call per graded cell that cell pricing omits. */
export interface JudgeCost {
  /** The judge's OpenRouter id, or null. */
  modelId: string | null;
  /** One per cell at most; only cells that produce a run are graded. */
  maxCalls: number;
  /** Null when the catalog has no entry. */
  price: Price | null;
}

/**
 * Judge lines printed with the total. No dollar figure: no judge call has been
 * measured, so the cost is named, bounded in calls and given its per-token price.
 */
export function judgeCostLines(cost: JudgeCost): string[] {
  if (!cost.modelId) {
    return ['Judging: this plan names no judge, so no grading calls are made and none are missing from the figure above.'];
  }
  const lines = [
    '! NOT IN THE TOTAL — the judge. The figure above prices MODEL RUNS ONLY.',
    `  This plan grades with ${cost.modelId}: one further API call per cell that produces a run,`,
    `  so up to ${cost.maxCalls} more call${cost.maxCalls === 1 ? '' : 's'} on top of the ${cost.maxCalls} run${cost.maxCalls === 1 ? '' : 's'} priced above.`,
  ];
  lines.push(cost.price
    ? `  That model costs $${cost.price.inputPerM.toFixed(2)}/M input and $${cost.price.outputPerM.toFixed(2)}/M output,`
      + ' but no judge call has ever been'
    : `  The catalog has no price for ${cost.modelId}, so its rate is unknown as well as its size, and no judge call has ever been`);
  lines.push(
    '  measured — so its token count is unknown and no dollar figure for it is invented here.',
    '  --max-spend DOES cover it (it reads what OpenRouter actually billed), so use that if the number matters.',
  );
  return lines;
}

/** Never show a small cost as $0.00, which reads as free. */
export function formatUsd(usd: number): string {
  if (usd !== 0 && Math.abs(usd) < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
