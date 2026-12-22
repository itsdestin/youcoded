// src/renderer/components/native-model-label.ts
//
// Short chip label for an arbitrary native model id. A local heuristic because ModelCatalog is
// network-backed, async, empty without keys and has nothing for custom endpoints. Best-effort:
// callers must also show the raw id (the chip's `title`).
import { stripSplitSuffix } from '../../shared/gguf-split';

/**
 * Quantization suffix. Matched on the whole trailing string because tags contain `_`
 * (`Q4_K_M`); covers a bare tag and unsloth's `UD-` prefix.
 */
const QUANT_SUFFIX = /(?:^|[-_])(?:UD[-_])?(?:I?Q\d+(?:_[A-Z0-9]+)*|[BF]F?16|F32|FP\d+)$/i;

/** Format tags that survive as tokens. */
const FORMAT_TOKEN = /^(?:GGUF|MLX)$/i;

/** Weight-file extensions. */
const EXT = /\.(?:gguf|bin|safetensors|pt|pth)$/i;

/** Upper-cased tokens. */
const ACRONYMS = new Set(['gpt', 'ai', 'llm', 'moe', 'vl', 'r1', 'qwq', 'sdk', 'oss']);

/** Leading vendor words to drop (leading only). */
const LEADING_NOISE = new Set(['claude', 'models', 'model']);

/** Title-case, keeping tokens with their own case or digits (`30B`, `Qwen3`). */
function titleToken(tok: string): string {
  if (ACRONYMS.has(tok.toLowerCase())) return tok.toUpperCase();
  // Mixed case or digits: intentional.
  if (/[A-Z]/.test(tok) || /\d/.test(tok)) {
    // Bare lowercase with digits still gets a capital.
    return /^[a-z]/.test(tok) ? tok[0].toUpperCase() + tok.slice(1) : tok;
  }
  return tok[0].toUpperCase() + tok.slice(1);
}

/**
 * `anthropic/claude-sonnet-5` → `Sonnet 5`
 * `Qwen3-30B-A3B-Q4_K_M.gguf` → `Qwen3 30B A3B`
 *
 * Returns '' only for an empty/whitespace id — callers treat that as "no model
 * bound" rather than rendering an empty chip.
 */
export function nativeModelLabel(modelId: string | undefined | null): string {
  if (!modelId) return '';

  // 1. Drop the org prefix (`org/model`).
  const tail = modelId.split('/').filter(Boolean).pop() ?? '';
  if (!tail) return '';

  // 2. Drop extension, then the split marker.
  const bare = stripSplitSuffix(tail.replace(EXT, ''));

  // 3. Strip quant suffixes before splitting; they can stack.
  let trimmed = bare;
  for (;;) {
    const next = trimmed.replace(QUANT_SUFFIX, '');
    if (next === trimmed) break;
    trimmed = next;
  }

  // 4. Split, joining version digits (4-6 → 4.6).
  let normalized = trimmed.replace(/\b(\d+)[-_]+(\d+)\b/g, '$1.$2');
  let tokens = normalized.split(/[-_]+/).filter(Boolean).filter((t) => !FORMAT_TOKEN.test(t));

  // 5. Strip leading vendor noise.
  while (tokens.length > 1 && LEADING_NOISE.has(tokens[0].toLowerCase())) tokens.shift();

  // All noise: show the raw tail rather than nothing.
  if (tokens.length === 0) return bare;

  return tokens.map(titleToken).join(' ');
}
