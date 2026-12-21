// The vocabulary for "how hard should the model think", shared by the harness (what to send)
// and the renderer (what the picker offers). No logic here beyond the ladder itself.
//
// WHY one ladder: pi, opencode and Hermes (the three harnesses this layer is ported from) all use
// the same ordered levels. Ours: off, minimal, low, medium, high, xhigh, max. "auto" is NOT a level:
// it means "send nothing and let the provider's own default apply" (Destin, 2026-12-18).

/** The levels a model can think at, weakest first. "off" is separate: not every model can do it. */
export const REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** A concrete choice the code can send: a level, or "off". */
export type EffortLevel = 'off' | ReasoningLevel;

/** What a chat stores: a concrete choice, or "auto" (send nothing). New chats are "auto". */
export type ChatEffort = 'auto' | EffortLevel;

export function isReasoningLevel(x: unknown): x is ReasoningLevel {
  return typeof x === 'string' && (REASONING_LEVELS as readonly string[]).includes(x);
}
function isEffortLevel(x: unknown): x is EffortLevel { return x === 'off' || isReasoningLevel(x); }
export function isChatEffort(x: unknown): x is ChatEffort { return x === 'auto' || isEffortLevel(x); }

/**
 * What the model catalogs say about one model's thinking. Kept from data we already download
 * (OpenRouter `reasoning.*`, models.dev `reasoning_options`, ChatGPT `supported_reasoning_levels`).
 * Absent on a CatalogModel = the source did not say; the harness then sends nothing about thinking.
 */
export interface ReasoningFacts {
  /** Levels the model accepts while thinking, weakest first. [] = no level choice (on/off only). */
  levels: ReasoningLevel[];
  /** The level the provider uses when none is sent, when the source names one. */
  defaultLevel?: ReasoningLevel;
  /** True when the model does NOT think unless asked (older budget-only Claude): a new chat then sends
   *  nothing and the picker shows "Off" as its default. */
  defaultsOff?: boolean;
  /** True only when the source (or a documented provider rule) says thinking can be switched off. */
  canTurnOff: boolean;
  /** Thinking is always on for this model (OpenRouter `reasoning.mandatory`). */
  mandatory?: boolean;
  /** How the model is steered: named levels, a token budget per level, or a plain on/off switch. */
  control?: 'effort' | 'budget' | 'toggle';
  /** Token-budget range, when control is 'budget' and the source publishes one (models.dev). */
  budget?: { min?: number; max?: number };
  /** False when the source says the model's endpoint refuses a thinking-summary request
   *  (ChatGPT `supports_reasoning_summary_parameter: false`). Absent = assume it accepts one. */
  summaries?: boolean;
}

/** What the model picker's Effort row needs for one native chat. Rides on SessionContext. */
export interface EffortChoices {
  /** The chat's saved choice. */
  chosen: ChatEffort;
  /** Levels this model supports (never includes "off"/"auto"; those are separate). */
  levels: ReasoningLevel[];
  /** "Off" is offered only when the model can turn thinking off. */
  canTurnOff: boolean;
}
