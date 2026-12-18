// One chat's thinking policy at request time: reads the model's facts, applies the effective effort
// (see wire.ts for the contract) and learns from a refused level.
//
// WHY a class in its own file: harness-session.ts is 4,700 lines and holds three other helpers'
// in-flight changes; its edits for this feature stay to a handful of call lines and everything with
// logic lives here, testable without a model.
import type { LanguageModel } from 'ai';
import type { ModelBinding } from '../../../shared/provider-types';
import type { ChatEffort, EffortLevel, ReasoningFacts, ReasoningLevel } from '../../../shared/reasoning-types';
import type { ProfileProviderType } from '../capability-profile';
import { clampLevel, isReasoningLevelRejection, levelsListedInError, lowestEffort } from './effort';
import { mergeProviderOptions, optionsKeyOf, planFor, resolveRequestReasoning, type ReasoningProviderOptions } from './wire';
import { REASONING_LEVELS } from '../../../shared/reasoning-types';

export interface SessionReasoningWiring {
  /** What the catalogs say about this binding's thinking; null = not said. Must not throw (a failure reads as null). */
  factsFor: (binding: ModelBinding) => Promise<ReasoningFacts | null>;
  /** The chat's saved choice, read at request time so a picker change applies to the next step. */
  chatEffort: () => ChatEffort;
}

/** Text of a failure including the provider's response body, where a refused level is named. */
function errorText(err: unknown): string {
  const e: any = (err as any)?.lastError ?? err;
  const parts = [typeof e === 'string' ? e : e?.message, typeof e?.responseBody === 'string' ? e.responseBody : undefined,
    e?.data ? safeJson(e.data) : undefined];
  return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' ');
}
function safeJson(x: unknown): string | undefined { try { return JSON.stringify(x); } catch { return undefined; } }

export class SessionReasoning {
  private facts = new Map<string, ReasoningFacts | null>();
  /** Levels a route told us it accepts after refusing one (per binding), replacing the catalog's list. */
  private learned = new Map<string, ReasoningLevel[]>();
  /** The level the last request actually asked for, so a refusal can be tied to it. */
  private lastSent: { route: string; level: ReasoningLevel } | undefined;

  constructor(
    private wiring: SessionReasoningWiring | undefined,
    private provider: () => ProfileProviderType | undefined,
    private binding: () => ModelBinding,
  ) {}

  private route(b: ModelBinding): string { return `${b.providerId}\u0000${b.modelId}`; }

  private async factsOf(b: ModelBinding): Promise<ReasoningFacts | undefined> {
    const key = this.route(b);
    if (!this.facts.has(key)) {
      let got: ReasoningFacts | null = null;
      try { got = (await this.wiring?.factsFor(b)) ?? null; } catch { got = null; }
      // A null answer is not cached: the catalog may simply not have loaded yet (offline start-up),
      // and caching "unknown" would hide the facts for the rest of the chat.
      if (got) this.facts.set(key, got); else return undefined;
    }
    const f = this.facts.get(key);
    if (!f) return undefined;
    const learned = this.learned.get(key);
    return learned ? { ...f, levels: learned } : f;
  }

  /** The facts for the current binding (for the picker), without learned narrowing. */
  async currentFacts(): Promise<ReasoningFacts | undefined> { return this.factsOf(this.binding()); }

  /**
   * Provider options for one request. `model` is the SDK model (its `provider` string names the
   * options key of openai-compatible clients). `helper` = a title or summary request: the lowest
   * thinking the model allows, never the chat's level. A specialist doing real work is NOT a helper.
   */
  async optionsFor(o: { model: LanguageModel; maxOutputTokens?: number; stepEffortOverride?: EffortLevel; helper?: boolean }): Promise<ReasoningProviderOptions> {
    if (!this.wiring) return {};
    const b = this.binding();
    const facts = await this.factsOf(b);
    if (!facts) { this.lastSent = undefined; return {}; }
    // THE CONTRACT: effort used = stepEffortOverride ?? chatEffort (helpers: the model's lowest level).
    const effort: ChatEffort = o.helper
      ? (lowestEffort(facts) ?? 'auto')
      : (o.stepEffortOverride ?? this.wiring.chatEffort());
    const provider = this.provider();
    if (!provider) { this.lastSent = undefined; return {}; }
    const out = o.helper && effort === 'auto' ? {} : resolveRequestReasoning({
      facts, provider, modelId: b.modelId, effort, maxOutputTokens: o.maxOutputTokens, optionsKey: optionsKeyOf(o.model),
    });
    const plan = planFor(facts, effort);
    this.lastSent = !o.helper && plan.kind === 'level' ? { route: this.route(b), level: plan.level } : undefined;
    return out;
  }

  /**
   * The thinking level a "retry with less thinking" should ask for, or `undefined` when no level would make the
   * request any different from the chat's own (F5/F6/F11 of the 2026-12-18 review).
   * WHY each rule:
   *  - nothing known about the model -> undefined: never guess an "off" form (Claude Opus 5.5 and Fable answer 400 to
   *    `thinking:disabled`); the retry then only raises the reply cap.
   *  - Anthropic -> the lowest LEVEL, never "off": Anthropic does not allow thinking to be switched off and on again in
   *    the middle of one assistant turn (a tool loop), so the retry keeps thinking on, at its weakest.
   *  - everyone else -> "off" when the model can turn it off, else its lowest level.
   *  - the request is compared with what the chat's own level would send; identical = a wasted full-allowance retry.
   */
  async retryEffort(o: { model: LanguageModel; maxOutputTokens?: number }): Promise<EffortLevel | undefined> {
    if (!this.wiring) return undefined;
    const b = this.binding();
    const facts = await this.factsOf(b);
    const provider = this.provider();
    if (!facts || !provider) return undefined;
    const candidate: EffortLevel | undefined = provider === 'anthropic' ? facts.levels[0] : lowestEffort(facts);
    if (!candidate) return undefined;
    const build = (effort: ChatEffort) => JSON.stringify(resolveRequestReasoning({
      facts, provider, modelId: b.modelId, effort, maxOutputTokens: o.maxOutputTokens, optionsKey: optionsKeyOf(o.model),
    }));
    return build(candidate) === build(this.wiring.chatEffort()) ? undefined : candidate;
  }

  /** Merge into a request's own providerOptions (the request's own values win on a clash). */
  merge(base: ReasoningProviderOptions | undefined, extra: ReasoningProviderOptions): ReasoningProviderOptions | undefined {
    return Object.keys(extra).length === 0 ? base : mergeProviderOptions(base, extra);
  }

  /**
   * A failed request: was it the provider refusing the thinking level we sent? If so, remember which
   * levels the route accepts (Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_recovery.py:659 — read them from the message, else drop the
   * refused level and everything stronger) and answer true ONCE so the caller retries the step.
   * A second refusal at a different level is allowed to learn again; the same level is never retried,
   * so a refusal that does not change the request ends the turn with the provider's own error.
   */
  noteRejection(err: unknown): boolean {
    const sent = this.lastSent;
    if (!sent) return false;
    const text = errorText(err);
    if (!isReasoningLevelRejection(text)) return false;
    const listed = levelsListedInError(text);
    const known = this.facts.get(sent.route)?.levels ?? [];
    const pool = listed.length > 0 ? listed : known.filter((l) => REASONING_LEVELS.indexOf(l) < REASONING_LEVELS.indexOf(sent.level));
    if (pool.length === 0) return false;
    // The retry must ask for something different, or it would fail the same way.
    if (clampLevel(sent.level, pool) === sent.level) return false;
    this.learned.set(sent.route, pool);
    this.lastSent = undefined;
    return true;
  }
}
