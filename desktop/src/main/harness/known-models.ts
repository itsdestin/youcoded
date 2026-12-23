// Curated model capability registry, keyed by family with a case-insensitive regex: the ONLY place a
// model name affects behavior. Unlisted models use the fallback. maxContextWindow is a sanity ceiling;
// the engine's real window wins.
export interface KnownModelEntry {
  match: string;                         // case-insensitive regex tested against modelId
  label: string;                         // human name (logs/UI)
  maxToolPresentation?: import('./capability-profile').ToolPresentation;
  promptVariant?: import('./capability-profile').PromptVariant;
  doomLoopThreshold?: number;
  supportsParallelToolCalls?: boolean;
  supportsTools?: boolean;               // false = no tool calling
  maxContextWindow?: number;             // documented trained max (discovery wins)
  /** Can this model accept image input? Overrides the provider default both ways,
  /** Overrides the provider default both ways: OpenRouter serves vision and text-only models alike. */
  supportsVision?: boolean;
}

// Facts from official model cards. `match` tolerates punctuation: quant-makers drop dots and vary separators.
export const KNOWN_MODELS: KnownModelEntry[] = [
  // https://huggingface.co/Qwen/Qwen3.6-35B-A3B
  { match: 'qwen\\W?3\\.?6.*(35b|moe|a\\d+b)', label: 'Qwen 3.6 MoE', maxToolPresentation: 'full', doomLoopThreshold: 3, supportsTools: true, maxContextWindow: 262144 },
  // https://huggingface.co/Qwen/Qwen3.5-9B
  { match: 'qwen\\W?3\\.?5.*9b', label: 'Qwen 3.5 9B', maxToolPresentation: 'simplified', doomLoopThreshold: 2, supportsTools: true, maxContextWindow: 262144 },
  // Small Qwen 3.5 must not fall to the window-only fallback, which would give a 2B the full skill catalog.
  // UNVERIFIED: maxContextWindow is inherited from the 9B (over-estimate is inert), and 'simplified' is
  // judged from parameter count. The digit must start a number, or "122b" / "35B-A3B" match.
  { match: 'qwen\\W?3\\.?5.*(?<![a-z0-9.])[0-4]b', label: 'Qwen 3.5 (small, ≤4B)', maxToolPresentation: 'simplified', doomLoopThreshold: 2, supportsTools: true, maxContextWindow: 262144 },
  // Only 122B-A10B is confirmed; "70b" is a tolerant fallback. https://huggingface.co/Qwen/Qwen3.5-122B-A10B
  { match: 'qwen\\W?3\\.?5.*(70b|122b)', label: 'Qwen 3.5 (large, MoE 122B-A10B)', maxToolPresentation: 'full', doomLoopThreshold: 3, supportsTools: true, maxContextWindow: 262144 },
  // https://ai.google.dev/gemma/docs/core/model_card_4
  // UNVERIFIED: llama.cpp tool calls need a build with the Gemma 4 template fix (~PR #21326).
  { match: 'gemma\\W?4.*e[24]b', label: 'Gemma 4 (E2B/E4B)', maxToolPresentation: 'simplified', doomLoopThreshold: 2, supportsTools: true, maxContextWindow: 131072 },
  // Same card and tool-call caveat as E2B/E4B.
  { match: 'gemma\\W?4', label: 'Gemma 4', maxToolPresentation: 'full', doomLoopThreshold: 3, supportsTools: true, maxContextWindow: 262144 },
  // Gemma 3n is a separate family with a 32K context ("3n" keeps it apart from Gemma 4).
  // UNVERIFIED: the card never mentions tool calling, so it is off. https://huggingface.co/google/gemma-3n-E4B-it
  { match: 'gemma\\W?3n', label: 'Gemma 3n (E2B/E4B)', maxToolPresentation: 'simplified', doomLoopThreshold: 2, supportsTools: false, maxContextWindow: 32768 },
];

export function matchKnownModel(modelId: string, registry: KnownModelEntry[] = KNOWN_MODELS): KnownModelEntry | undefined {
  return registry.find((e) => { try { return new RegExp(e.match, 'i').test(modelId); } catch { return false; } });
}
