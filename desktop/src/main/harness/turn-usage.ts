// What one turn spent: tokens, the dollar figure the screen shows, and the usage records the turn's events carry.
import type { TranscriptUsage } from '../../shared/types';
import { costForUsage, costForSteps, preferredCostUsd, type ModelPricing } from './pricing';
import { contextUsedAfterStep } from './context-meter';
import type { StepUsage } from './harness-session';

/** The parts of a finished step this counts. */
export interface CountedStep {
  usage: StepUsage;
  measuredUsage?: StepUsage;
  completeMeasuredUsage?: boolean;
  providerCostUsd?: number;
  servedBy?: string;
  generationMs: number;
  reasoningReplayed?: boolean;
}

const zero = () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, expectedRebuild: false });

export class TurnUsageMeter {
  /** The turn's sum. The driver sets `expectedRebuild` when it moves the prompt prefix on purpose. */
  readonly total = zero();
  // Measured only: live progress never shows estimates.
  private readonly measured = zero();
  private reasoningTokens = 0;                       // subset of total.outputTokens
  private readonly stepUsages: StepUsage[] = [];     // per request, so a tiered rate card is applied per request
  // Estimated spend of retried attempts: `pending` until the next fold, `failed` once inside the total.
  private pending = { inputTokens: 0, outputTokens: 0 };
  private failed = { inputTokens: 0, outputTokens: 0 };
  private allStepsMeasured = true;
  // The provider's own bill is used only if every counted step reported one; a partial sum would look like
  // disagreement.
  private providerCost: number | undefined;
  private steps = 0;
  private stepsWithProviderCost = 0;
  private readonly servedBy: string[] = [];          // distinct serving companies this turn
  private generationMs = 0;                          // generating time only, for a true speed
  // Set once usage ships: turn-complete's emit can throw into the catch, which must not report it again.
  private reported = false;

  // Price fixed at turn start, so a mid-stream swap cannot re-price tokens already produced.
  constructor(private readonly pricing: ModelPricing | null | undefined, private readonly free: boolean | undefined) {}

  addFailedAttempt(spent: { inputTokens: number; outputTokens: number }): void {
    this.pending.inputTokens += spent.inputTokens; this.pending.outputTokens += spent.outputTokens;
  }

  /** A request beside the turn's own steps (the automatic check): billed, so it counts, but it is no step. */
  addSideCall(usage: { inputTokens: number; outputTokens: number }): void {
    this.addFailedAttempt(usage);
    this.foldFailedAttempts();
  }

  private foldFailedAttempts(): void {
    const f = this.pending; this.pending = { inputTokens: 0, outputTokens: 0 };
    if (f.inputTokens === 0 && f.outputTokens === 0) return;
    this.total.inputTokens += f.inputTokens; this.total.outputTokens += f.outputTokens;
    this.failed = { inputTokens: this.failed.inputTokens + f.inputTokens, outputTokens: this.failed.outputTokens + f.outputTokens };
    this.stepUsages.push({ ...f, cacheReadTokens: 0, cacheCreationTokens: 0 });
  }

  addStep(step: CountedStep): void {
    this.foldFailedAttempts();   // attempts that failed before this one were billed too
    this.stepUsages.push(step.usage);
    this.reasoningTokens += step.usage.reasoningTokens ?? 0;
    add(this.total, step.usage);
    if (step.measuredUsage) add(this.measured, step.measuredUsage);
    this.measured.expectedRebuild = this.total.expectedRebuild;
    if (!step.completeMeasuredUsage) this.allStepsMeasured = false;
    this.steps++;
    if (step.providerCostUsd !== undefined) {
      this.stepsWithProviderCost++;
      this.providerCost = (this.providerCost ?? 0) + step.providerCostUsd;
    }
    if (step.servedBy && !this.servedBy.includes(step.servedBy)) this.servedBy.push(step.servedBy);
    this.generationMs += step.generationMs;
  }

  /** The dollar figure shown: the provider's bill (plus failed attempts) when complete, else the estimate. */
  private shownCostUsd(estimated: number | null = costForSteps(this.stepUsages, this.total, this.pricing)): number | null {
    const covered = this.steps > 0 && this.stepsWithProviderCost === this.steps && this.providerCost !== undefined;
    const failedCost = costForUsage({ ...this.failed, cacheReadTokens: 0, cacheCreationTokens: 0 }, this.pricing) ?? 0;
    return preferredCostUsd({ free: this.free, providerCostUsd: covered ? this.providerCost! + failedCost : undefined, estimatedCostUsd: estimated });
  }

  /** Estimated USD so far, for the spending pause. 0 when free or unpriced: an unknown price is never guessed. */
  spentUsd(): number {
    return this.free || !this.pricing ? 0 : this.shownCostUsd() ?? 0;
  }

  /** The live figures after `step` (already added). */
  progress(step: CountedStep, contextLength: number | null) {
    return {
      ...this.measured,
      contextLength,
      liveProgress: true as const,
      ...(step.measuredUsage && step.completeMeasuredUsage && step.measuredUsage.inputTokens > 0
        ? { contextUsedTokens: contextUsedAfterStep({ ...step.measuredUsage, reasoningTokens: step.usage.reasoningTokens, reasoningReplayed: step.reasoningReplayed === true }) } : {}),
      // Incomplete is not unpriced: omit cost; keep null for unpriced and free.
      ...(!this.allStepsMeasured && !this.free && this.pricing
        ? {} : { costUsd: this.free || !this.allStepsMeasured ? null : this.shownCostUsd(costForUsage(this.measured, this.pricing)) }),
      free: this.free ?? false,
      ...(this.stepsWithProviderCost === this.steps ? { providerCostUsd: this.providerCost } : {}),
    };
  }

  /** Usage of whole finished steps for a turn that will not reach turn-complete (Stop or error). No key when nothing
   *  was measured: zero would read as free. */
  abandoned(): { usage?: TranscriptUsage } {
    if (this.reported) return {};
    this.reported = true;
    this.foldFailedAttempts();
    const t = this.total;
    if (!(t.inputTokens > 0 || t.outputTokens > 0 || t.cacheReadTokens > 0 || t.cacheCreationTokens > 0)) return {};
    return {
      usage: {
        ...t,
        ...(this.reasoningTokens > 0 ? { reasoningTokens: this.reasoningTokens } : {}),
        costUsd: this.shownCostUsd(),
        free: this.free ?? false,
      },
    };
  }

  /** The turn-complete record. Whatever happens after this, these tokens count as reported. */
  completed(startedAt: number, contextLength: number | null, contextUsedTokens: number) {
    const seconds = Math.max((this.generationMs || (Date.now() - startedAt)) / 1000, 0.001);
    // Our estimate; the shown figure prefers the provider's.
    const costUsd = this.free ? null : costForSteps(this.stepUsages, this.total, this.pricing);
    const providerCostUsd = this.steps > 0 && this.stepsWithProviderCost === this.steps ? this.providerCost : undefined;
    this.reported = true;
    return {
      ...this.total,
      ...(this.reasoningTokens > 0 ? { reasoningTokens: this.reasoningTokens } : {}),
      tokensPerSecond: Math.round(this.total.outputTokens / seconds),
      contextLength,
      contextUsedTokens,
      costUsd: this.shownCostUsd(costUsd),
      // Free and unpriced are different facts; never claim free unproven.
      free: this.free ?? false,
      // No key rather than $0.
      ...(providerCostUsd === undefined ? {} : { providerCostUsd }),
      ...(this.servedBy.length ? { servedBy: this.servedBy } : {}),
    };
  }
}

function add(sum: ReturnType<typeof zero>, u: StepUsage): void {
  sum.inputTokens += u.inputTokens;
  sum.outputTokens += u.outputTokens;
  sum.cacheReadTokens += u.cacheReadTokens;
  sum.cacheCreationTokens += u.cacheCreationTokens;
}
