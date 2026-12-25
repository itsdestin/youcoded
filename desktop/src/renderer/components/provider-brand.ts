// The ONE map from a model's maker to its chip colour (text + border) and icon, shared by
// Claude Code and native chips. Keyword match on the model id (OpenRouter `org/model`, GGUF
// filename, raw API id), with provider type as fallback.

/** A resolved brand for a model chip. */
export interface ModelBrand {
  /** Brand colour, applied inline: brand colours are theme-independent. */
  color: string;
  /** Name for the icon's title/aria. */
  brandName: string;
  /** Rendered by `<ProviderIcon>`. */
  icon?: ProviderIconKey;
}

export type ProviderIconKey =
  | 'openai'
  | 'anthropic'
  | 'claudecode'
  // A chat run by Antigravity's agent, whatever model family it picked.
  | 'antigravity'
  | 'google'
  | 'qwen'
  | 'grok'
  | 'kimi'
  | 'deepseek'
  | 'meta'
  | 'mistral'
  | 'cohere'
  | 'perplexity'
  // For the setup "Log in with" buttons: Claude's spark, not Anthropic's "A".
  | 'claude'
  | 'openrouter';

// Brand palettes: CSS variables (globals.css --brand-*), per theme for ≥4.5:1 contrast.

const OPENAI_COLOR = 'var(--brand-openai)';
const ANTHROPIC_COLOR = 'var(--brand-claude)';
const ANTIGRAVITY_COLOR = 'var(--brand-antigravity)';
/** Every Antigravity row, including claude-* families run inside it. */
export const ANTIGRAVITY_BRAND: { color: string; brandName: string; icon: ProviderIconKey } = { color: ANTIGRAVITY_COLOR, brandName: 'Antigravity', icon: 'antigravity' };
const QWEN_COLOR = 'var(--brand-qwen)';
const GOOGLE_COLOR = 'var(--brand-google)';
const GROK_COLOR = 'var(--brand-grok)';
const KIMI_COLOR = 'var(--brand-kimi)';
const DEEPSEEK_COLOR = 'var(--brand-deepseek)';
const META_COLOR = 'var(--brand-meta)';
const MISTRAL_COLOR = 'var(--brand-mistral)';
const COHERE_COLOR = 'var(--brand-cohere)';
const PERPLEXITY_COLOR = 'var(--brand-perplexity)';

// Detection: regexes against the lowercased model id (org prefix kept). First match wins, so
// order matters.

interface BrandRule {
  color: string;
  brandName: string;
  icon?: ProviderIconKey;
  /** Matched against the lowercased model id. */
  idPatterns: RegExp[];
  /** Fallback provider types when the id matches nothing. */
  providerTypes?: string[];
}

const BRAND_RULES: BrandRule[] = [
  {
    color: ANTHROPIC_COLOR,
    brandName: 'Claude',
    icon: 'anthropic',
    providerTypes: ['anthropic'],
    idPatterns: [
      /claude/i,
      /anthropic/i,
      /opus/i,
      /sonnet/i,
      /haiku/i,
      /fable/i,
    ],
  },
  {
    color: OPENAI_COLOR,
    brandName: 'OpenAI',
    icon: 'openai',
    providerTypes: ['openai'],
    idPatterns: [
      /openai/i,
      /gpt/i,
      /\bo\d+\b/i,         // o1, o3, o4
      /chatgpt/i,
      /dall-?e/i,
    ],
  },
  {
    color: DEEPSEEK_COLOR,
    brandName: 'DeepSeek',
    icon: 'deepseek',
    idPatterns: [
      /deepseek/i,
      /\br1\b/i,
      /\bv3\b/i,
    ],
  },
  {
    color: GOOGLE_COLOR,
    brandName: 'Google',
    icon: 'google',
    providerTypes: ['google'],
    idPatterns: [
      /gemini/i,
      /gemma/i,
      /palm/i,
      /bard/i,
      /google/i,
    ],
  },
  {
    color: QWEN_COLOR,
    brandName: 'Qwen',
    icon: 'qwen',
    idPatterns: [
      /qwen/i,
      /qwq/i,
    ],
  },
  {
    color: MISTRAL_COLOR,
    brandName: 'Mistral',
    icon: 'mistral',
    idPatterns: [
      /mistral/i,
      /mixtral/i,
      /codestral/i,
      /pixtral/i,
      /ministral/i,
    ],
  },
  {
    color: META_COLOR,
    brandName: 'Meta',
    icon: 'meta',
    idPatterns: [
      /meta-llama/i,
      /\bllama/i,
    ],
  },
  {
    color: GROK_COLOR,
    brandName: 'Grok',
    icon: 'grok',
    providerTypes: ['xai'],
    idPatterns: [
      /grok/i,
      /x-?ai/i,
    ],
  },
  {
    color: KIMI_COLOR,
    brandName: 'Kimi',
    icon: 'kimi',
    providerTypes: ['moonshot'],
    idPatterns: [
      /kimi/i,
      /moonshot/i,
    ],
  },
  {
    color: PERPLEXITY_COLOR,
    brandName: 'Perplexity',
    icon: 'perplexity',
    idPatterns: [
      /perplexity/i,
      /sonar/i,
    ],
  },
  {
    color: COHERE_COLOR,
    brandName: 'Cohere',
    icon: 'cohere',
    idPatterns: [
      /cohere/i,
      /command-r/i,
    ],
  },
];

/** Brand from model id, falling back to provider type; null = use the default chip colour. */
export function resolveModelBrand(
  modelId: string | undefined | null,
  providerType?: string | undefined | null,
): ModelBrand | null {
  if (!modelId && !providerType) return null;

  // The Claude Code runtime is its own identity and must win before the id sweep, which would
  // give its `claude-*` ids the Anthropic mark. The resume browser passes providerType 'claude-code'.
  if (providerType === 'claude-code') {
    return { color: ANTHROPIC_COLOR, brandName: 'Claude Code', icon: 'claudecode' };
  }
  // Same for Antigravity.
  if (providerType === 'antigravity') return ANTIGRAVITY_BRAND;

  const id = (modelId ?? '').toLowerCase();

  // Pass 1: model id.
  for (const rule of BRAND_RULES) {
    if (id && rule.idPatterns.some((re) => re.test(id))) {
      return { color: rule.color, brandName: rule.brandName, icon: rule.icon };
    }
  }

  // Pass 2: provider type.
  if (providerType) {
    for (const rule of BRAND_RULES) {
      if (rule.providerTypes?.includes(providerType)) {
        return { color: rule.color, brandName: rule.brandName, icon: rule.icon };
      }
    }
  }

  return null;
}
