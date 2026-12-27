// Shipped fallback for curated-models.json at the youcoded repo root (fetched at
// runtime); keep the two the same shape. Recommendations only: any HF GGUF runs.
import type { CuratedModel } from '../../shared/model-manager-types';

export const CURATED_SCHEMA_VERSION = 1;

// `sampling` is each maker's own model-card / repo recommendation (non-thinking general use; these files
// carry none). Read from this shipped list, so a fetched list without the field changes nothing.
export const SHIPPED_CURATED: CuratedModel[] = [
  { id: 'qwen35-2b', label: 'Qwen3.5 2B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-2B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Tiny and fast — great on low-memory machines.', sampling: { temperature: 1, topP: 1, topK: 20, minP: 0, repeatPenalty: 1 } },
  { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.', sampling: { temperature: 0.7, topP: 0.8, topK: 20, minP: 0, repeatPenalty: 1 } },
  { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google.' },
  { id: 'qwen35-9b', label: 'Qwen3.5 9B', tier: 'everyday', hfRepo: 'unsloth/Qwen3.5-9B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Noticeably smarter than the smallest models; still light.', sampling: { temperature: 0.7, topP: 0.8, topK: 20, minP: 0, repeatPenalty: 1 } },
  { id: 'gemma4-12b', label: 'Gemma 4 12B', tier: 'everyday', hfRepo: 'unsloth/gemma-4-12b-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Capable Google model that can read pictures.' },
  { id: 'gpt-oss-20b', label: 'GPT-OSS 20B', tier: 'everyday', hfRepo: 'unsloth/gpt-oss-20b-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'OpenAI’s free downloadable model — great general assistant.', sampling: { temperature: 1, topP: 1 } },
  { id: 'gemma4-26b-a4b', label: 'Gemma 4 26B-A4B', tier: 'everyday', hfRepo: 'unsloth/gemma-4-26B-A4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Big-model answers at close to small-model speed.' },
  { id: 'qwen36-27b', label: 'Qwen3.6 27B', tier: 'everyday', hfRepo: 'unsloth/Qwen3.6-27B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Newest Qwen — top everyday pick if it fits.' },
  { id: 'qwen35-35b-a3b', label: 'Qwen3.5 35B-A3B', tier: 'large', hfRepo: 'unsloth/Qwen3.5-35B-A3B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Big-model answers on a strong computer.' },
  { id: 'gpt-oss-120b', label: 'GPT-OSS 120B', tier: 'large', hfRepo: 'unsloth/gpt-oss-120b-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'OpenAI’s largest free model — needs a very powerful computer.', sampling: { temperature: 1, topP: 1 } },
  { id: 'qwen35-122b-a10b', label: 'Qwen3.5 122B-A10B', tier: 'large', hfRepo: 'unsloth/Qwen3.5-122B-A10B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'A top free model — for computers with lots of memory.' },
];
