// One chat's thinking policy at request time: model facts, effective effort (see wire.ts) and levels
// learned from refusals. Separate so it is testable without a model.
import type { LanguageModel } from 'ai';
import type { ModelBinding } from '../../../shared/provider-types';
import type { ChatEffort, EffortLevel, ReasoningFacts, ReasoningLevel } from '../../../shared/reasoning-types';
import type { ProfileProviderType } from '../capability-profile';
import { clampLevel, isReasoningLevelRejection, levelsListedInError, lowestEffort } from './effort';
import { mergeProviderOptions, optionsKeyOf, planFor, resolveRequestReasoning, type ReasoningProviderOptions } from './wire';
import { REASONING_LEVELS } from '../../../shared/reasoning-types';

export interface SessionReasoningWiring {
  // null = not said; must not throw.
  factsFor: (binding: ModelBinding) => Promise<ReasoningFacts | null>;
  // Read at request time so a picker change applies to the next step.
  chatEffort: () => ChatEffort;
  /** The service refused a level: these are the ones it takes, for the model menu (card #375). */
  onLevelsLearned?: (binding: ModelBinding, levels: ReasoningLevel[]) => void;
}

// Includes the response body, where a refused level is named.
function errorText(err: unknown): string {
  const e: any = (err as any)?.lastError ?? err;
  const parts = [typeof e === 'string' ? e : e?.message, typeof e?.responseBody === 'string' ? e.responseBody : undefined,
    e?.data ? safeJson(e.data) : undefined];
  return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' ');
}
function safeJson(x: unknown): string | undefined { try { return JSON.stringify(x); } catch { return undefined; } }

export class SessionReasoning {
  private facts = new Map<string, ReasoningFacts | null>();
  // Levels a route accepts after refusing one, per binding.
  private learned = new Map<string, ReasoningLevel[]>();
  // So a refusal can be tied to what was sent.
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
      // Null is not cached: the catalog may not have loaded yet.
      if (got) this.facts.set(key, got); else return undefined;
    }
    const f = this.facts.get(key);
    if (!f) return undefined;
    const learned = this.learned.get(key);
    return learned ? { ...f, levels: learned } : f;
  }

  // Without learned narrowing (for the picker).
  async currentFacts(): Promise<ReasoningFacts | undefined> { return this.factsOf(this.binding()); }

  /** Provider options for one request. `helper` = a title or summary request (lowest thinking, never
   * the chat's level); a specialist is not a helper. */
  async optionsFor(o: { model: LanguageModel; maxOutputTokens?: number; stepEffortOverride?: EffortLevel; helper?: boolean }): Promise<ReasoningProviderOptions> {
    if (!this.wiring) return {};
    const b = this.binding();
    const facts = await this.factsOf(b);
    if (!facts) { this.lastSent = undefined; return {}; }
    // Effort = stepEffortOverride ?? chatEffort.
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

  /** Level for a "retry with less thinking", or undefined when nothing would differ from the chat's own
   * request (a wasted retry). Unknown model: never guess "off" (some Claude answers 400). Anthropic:
   * lowest level, since thinking cannot be toggled mid-turn. Others: "off" if possible, else lowest. */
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

  // The request's own values win.
  merge(base: ReasoningProviderOptions | undefined, extra: ReasoningProviderOptions): ReasoningProviderOptions | undefined {
    return Object.keys(extra).length === 0 ? base : mergeProviderOptions(base, extra);
  }

  /** Was this failure the provider refusing our thinking level? If so learn the accepted levels and
   * return true once so the step retries; the same level is never retried. */
  noteRejection(err: unknown): boolean {
    const sent = this.lastSent;
    if (!sent) return false;
    const text = errorText(err);
    if (!isReasoningLevelRejection(text)) return false;
    const listed = levelsListedInError(text);
    const known = this.facts.get(sent.route)?.levels ?? [];
    const pool = listed.length > 0 ? listed : known.filter((l) => REASONING_LEVELS.indexOf(l) < REASONING_LEVELS.indexOf(sent.level));
    if (pool.length === 0) return false;
    // Must ask something different.
    if (clampLevel(sent.level, pool) === sent.level) return false;
    this.learned.set(sent.route, pool);
    this.wiring?.onLevelsLearned?.(this.binding(), pool);
    this.lastSent = undefined;
    return true;
  }
}
