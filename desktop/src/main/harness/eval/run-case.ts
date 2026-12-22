// Drives one model through the battery inside a disposable fixture.
// No Electron (HarnessSession takes injected modelFactory, decide and askUser), so
// the runner never touches the live app: no userData, no ~/.youcoded, no safeStorage.
import * as fs from 'fs';
import { HarnessSession, type ModelFactory } from '../harness-session';
import { ASSISTANT_PRESET } from '../../../shared/harness-manifest';
import { CORE_TOOLS } from '../tools';
import { seedFixtureWorkspace } from './fixture-workspace';
import { assembleSystemPrompt } from '../prompt-assembly';
import { prepareProjectInstructions } from '../injection/project-instructions';
import { resolvePreset } from '../preset-registry';
import { BATTERY_PROMPT } from './battery';
import type { TranscriptEvent, EventOf } from '../../../shared/types';
import type { AskRequest, AskDecision } from '../permission-broker';
import type { SkillCatalog } from '../skills/skill-catalog';
import type { ToolServices, NativeTool } from '../tools/types';
import { ddgBackend } from '../search/backends/ddg';

export type CaseOutcome = 'complete' | 'wrapped-up' | 'no-review' | 'error';

export interface CaseMetrics {
  wallClockMs: number;
  toolCalls: number;
  asks: number;
  stepGates: number;
  /**
   * A COUNT of assistant-thinking events, not tokens (StepUsage has no reasoning
   * field). It makes a provider-side reasoning shift visible.
   */
  thinkingEvents: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * USD the provider itself billed (OpenRouter `usage.cost`), summed over turns.
   * `undefined` if any turn reported nothing: never a partial sum, never 0.
   */
  providerCostUsd?: number;
  /** One per turn-complete, in order. An interrupted (timed-out) turn emits none. */
  stopReasons: string[];
  /** Tool names invoked, sorted: the evidence run-facts.ts checks review claims against. */
  toolsUsed: string[];
  /** (toolName, input) pairs seen at least REPEAT_REPORT_FLOOR times. Diagnostic only. */
  repeats: { key: string; count: number }[];
}

export interface CaseRun {
  label: string;
  modelId: string;
  review: string;
  events: TranscriptEvent[];
  toolCalls: number;
  asks: number;
  // Times the max_steps budget gate fired (allowed or denied): the model needed extra room.
  stepGates: number;
  fixtureRoot: string;
  /**
   * `wrapUpReason` set wins: 'wrapped-up' means a wrap-up turn ran, not that it
   * delivered, so check `review`/`error` too. Otherwise 'error', 'complete' or 'no-review'.
   */
  outcome: CaseOutcome;
  /**
   * What sent the run to a wrap-up turn; undefined when the testing turn ended on its own.
   * 'stopped-early' = it ended with no review.
   */
  wrapUpReason?: 'budget' | 'timeout' | 'stopped-early';
  /** The real error message, never a substitute. */
  error?: string;
  metrics: CaseMetrics;
}

// max_steps gates allowed before denying. A denied gate ends the whole turn
// (unlike doom_loop), losing a paid run's review. The budget is above every
// healthy run, so one continuation is grace; past it the wrap-up turn takes over.
export const STEP_GATE_ALLOWANCE = 1;

// A second turn on the same session when testing is cut short: it keeps the whole
// history, and a model that was never asked never writes the deliverable.
export const WRAP_UP_PROMPT =
  'Your testing budget is spent. Do not run any more tools — any tool call you ' +
  'make now will be denied. Write your review of the harness now, covering ' +
  'whatever you managed to test.';

// One message only, so much smaller than the testing phase.
export const WRAP_UP_TIMEOUT_MS = 120_000;

/**
 * Assistant text from `sliceFrom` on, only what follows window-local index `anchor`.
 * Shared by the 'stopped-early' check and the final extraction so they agree on
 * what counts as a review.
 */
function pickReview(events: TranscriptEvent[], sliceFrom: number, anchor: number): string {
  return events
    .slice(sliceFrom)
    .filter((e, i): e is EventOf<'assistant-text'> => e.type === 'assistant-text' && i > anchor)
    .map((e) => e.data.text ?? '')
    .join('')
    .trim();
}

// Diagnostic only: repeats are reported, never acted on. Do not turn this into a
// wrap-up trigger: the battery MANDATES identical calls (`pwd` persistence checks,
// Read before each Edit), so any threshold truncates healthy runs.
export const REPEAT_REPORT_FLOOR = 5;

// Wall-clock ceiling for the testing phase. Keep it loose enough that
// BATTERY_STEP_BUDGET, not the deadline, is what binds (~8.6s a step).
export const BATTERY_TIMEOUT_MS = 1_200_000;

// Explicit output ceiling: unset, OpenRouter reserves the model's full hosted max
// against the balance and fails with "can only afford". Keep it small: fitToContext
// budgets history as contextLength - maxTokens - 1024, and a non-positive budget
// keeps only one message (the model loses all memory of the run). Set here, not on
// ASSISTANT_PRESET, which every real session shares.
export const BATTERY_MAX_OUTPUT_TOKENS = 8_000;

// For a roster entry with no contextLength; matches fitToContext's default.
// Too small only compacts earlier, too big 400s mid-run.
export const DEFAULT_BATTERY_CONTEXT_LENGTH = 32_768;

// Cap on the window used, because history rides on every request (cost).
// Raise it if models lose context to compaction before finishing.
export const BATTERY_CONTEXT_CAP = 64_000;

/** fitToContext's reserve on top of maxTokens. */
const FIT_TO_CONTEXT_RESERVE = 1_024;

/** Minimum share of the window left for history to be worth paying for. */
const MIN_HISTORY_SHARE = 0.5;

/** Throws before any spend if the output ceiling has eaten the history budget. */
export function assertHistoryBudget(contextLength: number): void {
  const budget = contextLength - BATTERY_MAX_OUTPUT_TOKENS - FIT_TO_CONTEXT_RESERVE;
  const share = budget / contextLength;
  if (share < MIN_HISTORY_SHARE) {
    throw new Error(
      `Battery misconfigured: a ${contextLength}-token window minus a `
      + `${BATTERY_MAX_OUTPUT_TOKENS}-token output ceiling minus a `
      + `${FIT_TO_CONTEXT_RESERVE}-token reserve leaves ${budget} tokens for history `
      + `(${Math.round(share * 100)}% of the window; at least `
      + `${Math.round(MIN_HISTORY_SHARE * 100)}% required). Lower `
      + `BATTERY_MAX_OUTPUT_TOKENS or raise the roster entry's contextLength.`,
    );
  }
}

// Deterministic budget, independent of app preferences.
export const BATTERY_STEP_BUDGET = 100;

// Fresh object: mutating the shared ASSISTANT_PRESET would leak into real sessions.
export const BATTERY_HARNESS = {
  ...ASSISTANT_PRESET,
  limits: {
    ...ASSISTANT_PRESET.limits,
    maxTokens: BATTERY_MAX_OUTPUT_TOKENS,
    maxSteps: BATTERY_STEP_BUDGET,
  },
};

export interface RunCaseOpts {
  modelFactory: ModelFactory;
  modelId: string;
  label: string;
  /** Defaults to BATTERY_PROMPT. */
  prompt?: string;
  /**
   * Forced final answer when cut short. Per task, because WRAP_UP_PROMPT asks for a
   * review of the harness. Defaults to it.
   */
  wrapUpPrompt?: string;
  /** Tool set for the session (lets a task detach one). Defaults to CORE_TOOLS. */
  tools?: NativeTool[];
  /** Wall-clock ceiling for one model's whole battery. */
  timeoutMs?: number;
  /** Keep the fixture on disk for debugging. Default false. */
  keepFixture?: boolean;
  /**
   * The model's window from the roster, capped at BATTERY_CONTEXT_CAP; omitted means
   * DEFAULT_BATTERY_CONTEXT_LENGTH.
   */
  contextLength?: number;
  /**
   * Written into the fixture as CLAUDE.md so assembleSystemPrompt reads it from disk.
   * null/absent = no file.
   */
  instructions?: string | null;
}

// No skills or rule injection: this machine's skills would make runs machine-dependent.
const EMPTY_SKILL_CATALOG: SkillCatalog = {
  list: () => [],
  load: (id: string) => {
    throw new Error(`no skills installed (review fixture): ${id}`);
  },
};

// Keyless DDG search so the battery can test WebSearch. Not SearchService: that
// reads the app's saved provider keys, which this runner must stay away from.
// Errors are not caught, so WebSearch reports DDG's real message. `fetchImpl` is
// the test seam.
export function makeReviewSearchServices(fetchImpl?: typeof fetch): ToolServices {
  return {
    search: {
      async search(query: string, signal: AbortSignal) {
        const results = await ddgBackend.search(query, { key: null, signal, fetchImpl });
        return { results, source: ddgBackend.id };
      },
    },
  };
}

export async function runCase(opts: RunCaseOpts): Promise<CaseRun> {
  // Checked before seeding the fixture or spending a token.
  const contextLength = Math.min(
    opts.contextLength ?? DEFAULT_BATTERY_CONTEXT_LENGTH,
    BATTERY_CONTEXT_CAP,
  );
  assertHistoryBudget(contextLength);
  const prompt = opts.prompt ?? BATTERY_PROMPT;
  const wrapUpPrompt = opts.wrapUpPrompt ?? WRAP_UP_PROMPT;

  const fixtureRoot = seedFixtureWorkspace(opts.instructions);
  // Fixture experiments must not inherit real instructions above their root.
  const projectInstructionFiles = await prepareProjectInstructions(fixtureRoot, 20_000, fixtureRoot);
  const events: TranscriptEvent[] = [];
  let toolCalls = 0;
  let asks = 0;
  let stepGates = 0;
  // Kept so a run that errors or times out still has something to write.
  const startedAt = Date.now();
  let thinkingEvents = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  // Two counters: one turn without a cost makes the figure absent, not short.
  let turnsCompleted = 0;
  let turnsWithProviderCost = 0;
  let providerCostUsd = 0;
  const stopReasons: string[] = [];
  const toolsUsed = new Set<string>();

  // During the wrap-up turn every tool call and max_steps gate is denied, so the
  // model can only answer.
  let wrappingUp = false;
  let wrapUpReason: CaseRun['wrapUpReason'];
  // Keyed on tool name + exact input. Reporting only.
  const repeatCounts = new Map<string, number>();

  const session = new HarnessSession(
    {
      sessionId: `review-${Date.now()}`,
      cwd: fixtureRoot,
      harness: BATTERY_HARNESS,
      // The real system prompt, not the manifest's one-line fallback; it also carries
      // <project-instructions>. No promptVariant, hasTools or instructionBudgetTokens is
      // passed: a local-small roster model, or a CLAUDE.md over 20k tokens, would not
      // match what the app sends.
      systemPrompt: assembleSystemPrompt({
        presetBody: resolvePreset('assistant').body,
        cwd: fixtureRoot,
        appVersion: 'eval',
        projectInstructionFiles,
      }),
      // Required: omitted, the 32_768 default minus the output ceiling can starve history.
      contextLength,
      binding: { providerId: 'openrouter', modelId: opts.modelId },
      // No pricing on purpose: eval/estimate.ts prices runs from the live catalog, and a
      // second rate card here could disagree with it.
      tools: opts.tools ?? CORE_TOOLS,
      // Allows everything except during wrap-up. This does NOT hold the fixture jail:
      // the path guard forces an 'ask' for paths outside cwd without calling decide().
      // askUser below is what holds it.
      decide: async () => ({ action: wrappingUp ? 'deny' : 'allow', denyListed: false }),
      // Answers only a real AskUserQuestion (no human is here). The other asks that
      // arrive here are policy decisions:
      //  - path outside the fixture: ALWAYS deny, or Write/Read reach this machine;
      //  - doom_loop: deny (fails only that call);
      //  - max_steps: allow up to STEP_GATE_ALLOWANCE (a deny ends the turn).
      // Never 'canceled': that aborts the whole turn. `asks` counts every ask.
      askUser: async (req: AskRequest): Promise<AskDecision> => {
        asks++;
        if (req.toolName === 'max_steps') {
          stepGates++;
          // During wrap-up there is no more testing to fund.
          if (wrappingUp) return { behavior: 'deny' };
          // Past the cap the turn ends with 'max_steps', which triggers the wrap-up turn.
          return stepGates <= STEP_GATE_ALLOWANCE
            ? { behavior: 'allow' }
            : { behavior: 'deny' };
        }
        // Interactive tools skip decide() and come straight here, so wrap-up must deny
        // AskUserQuestion here too.
        if (wrappingUp && req.toolName === 'AskUserQuestion') return { behavior: 'deny' };
        const questions = req.toolName === 'AskUserQuestion'
          ? (req.toolInput?.questions as
              | Array<{ question: string; options?: { label: string }[] }>
              | undefined)
          : undefined;
        if (!Array.isArray(questions)) return { behavior: 'deny' };
        const answers: Record<string, string> = {};
        for (const q of questions) answers[q.question] = q.options?.[0]?.label ?? 'yes';
        return { behavior: 'allow', updatedInput: { questions, answers } };
      },
      skillCatalog: EMPTY_SKILL_CATALOG,
      // Without this WebSearch reports it is not wired.
      toolServices: makeReviewSearchServices(),
    },
    opts.modelFactory,
  );

  session.on('transcript-event', (e: TranscriptEvent) => {
    events.push(e);
    // 'tool-use' fires before every gate, so wrap-up calls (all denied) are excluded;
    // toolCalls and toolsUsed stay paired. asks/stepGates do include wrap-up denials.
    // toolsUsed is what was ATTEMPTED, not what ran (validation or a guard may have
    // refused it), so run-facts.ts's unbacked-claims check only catches zero attempts.
    // Do not filter on isError: exercised error paths count.
    if (e.type === 'tool-use' && !wrappingUp) {
      toolCalls++;
      // The field is `toolName`, not `name`.
      if (e.data.toolName) toolsUsed.add(e.data.toolName);
      // Diagnostic only (see REPEAT_REPORT_FLOOR).
      const key = `${e.data.toolName ?? '?'} ${JSON.stringify(e.data.toolInput ?? {})}`;
      repeatCounts.set(key, (repeatCounts.get(key) ?? 0) + 1);
    }
    if (e.type === 'assistant-thinking') thinkingEvents++;
    if (e.type === 'turn-complete') {
      if (e.data.stopReason) stopReasons.push(e.data.stopReason);
      inputTokens += e.data.usage?.inputTokens ?? 0;
      outputTokens += e.data.usage?.outputTokens ?? 0;
      turnsCompleted++;
      const billed = e.data.usage?.providerCostUsd;
      if (typeof billed === 'number' && Number.isFinite(billed)) {
        turnsWithProviderCost++;
        providerCostUsd += billed;
      }
    }
  });

  // try/finally so the fixture and session are always torn down.
  try {
    const timeoutMs = opts.timeoutMs ?? BATTERY_TIMEOUT_MS;
    // The real caught message, never a guessed cause.
    let error: string | undefined;

    // The deadline INTERRUPTS rather than rejecting, so send() resolves with what was
    // gathered. unref() so the timer never holds the process open.
    const deadline = setTimeout(() => {
      wrapUpReason ??= 'timeout';
      session.interrupt();
    }, timeoutMs);
    deadline.unref();

    // Scopes the session-error scan to this turn; the wrap-up send() appends to the
    // same array.
    const eventsBeforeSend = events.length;
    try {
      await session.send(prompt);
    } catch (err) {
      // Salvage the transcript; keep the real message.
      error = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(deadline);
    }

    // A provider error that outlives retries does not reject send(): it arrives as a
    // 'session-error' event. Without this it reads as a false 'no-review'.
    if (!error) {
      const sessionError = events
        .slice(eventsBeforeSend)
        .find((e) => e.type === 'session-error');
      // A textless session-error must still count as an error.
      if (sessionError) error = sessionError.data.text ?? 'session error (no message provided)';
    }

    // stopReason is the only record of a denied gate. Do not overwrite 'timeout' or
    // let it outrank a thrown error.
    if (!wrapUpReason && !error && stopReasons.at(-1) === 'max_steps') wrapUpReason = 'budget';

    // The turn ended on its own with no review. Uses the same anchored test as the
    // final extraction: mid-run narration is not a review.
    if (!wrapUpReason && !error) {
      const endedWithoutReview = !pickReview(
        events,
        0,
        events.reduce((last, e, i) => (e.type === 'tool-result' ? i : last), -1),
      );
      if (endedWithoutReview) wrapUpReason = 'stopped-early';
    }

    // The wrap-up review is sliced from here, so the interrupted turn's narration stays out.
    let sliceFrom = 0;

    if (wrapUpReason) {
      wrappingUp = true;
      sliceFrom = events.length;
      // A second send(): own error-scan marker and own deadline.
      const wrapEventsBeforeSend = events.length;
      const wrapDeadline = setTimeout(() => session.interrupt(), WRAP_UP_TIMEOUT_MS);
      wrapDeadline.unref();
      try {
        await session.send(wrapUpPrompt);
      } catch (err) {
        // A failed wrap-up is not fatal: the testing transcript is still worth writing.
        error ??= err instanceof Error ? err.message : String(err);
      } finally {
        clearTimeout(wrapDeadline);
      }
      // As above: model errors arrive as events.
      if (!error) {
        const wrapSessionError = events
          .slice(wrapEventsBeforeSend)
          .find((e) => e.type === 'session-error');
        if (wrapSessionError) error = wrapSessionError.data.text ?? 'session error (no message provided)';
      }
    }

    // assistant-text events are streaming deltas across the whole run; the review is
    // what follows the last tool result (with no tool call, everything). After a
    // wrap-up, only that turn's events count.
    const isWrapUpWindow = wrapUpReason !== undefined;
    const reviewWindow = events.slice(sliceFrom);
    // Anchored pick first (drops narration before the answer). Fall back to the whole
    // window only if empty: a wrap-up model may answer and then try one more denied
    // tool, which moves the anchor past the review.
    const lastToolResultIndex = reviewWindow.reduce(
      (last, e, i) => (e.type === 'tool-result' ? i : last),
      -1,
    );
    const review = pickReview(events, sliceFrom, lastToolResultIndex)
      || (isWrapUpWindow ? pickReview(events, sliceFrom, -1) : '');

    // wrapUpReason wins over error; error wins over a partial review.
    const outcome: CaseOutcome =
      wrapUpReason ? 'wrapped-up'
      : error ? 'error'
      : review ? 'complete'
      : 'no-review';

    return {
      label: opts.label, modelId: opts.modelId, review, events,
      toolCalls, asks, stepGates, fixtureRoot,
      outcome, wrapUpReason, error,
      metrics: {
        wallClockMs: Date.now() - startedAt,
        toolCalls, asks, stepGates, thinkingEvents, inputTokens, outputTokens,
        // Absent unless EVERY turn reported a figure.
        ...(turnsCompleted > 0 && turnsWithProviderCost === turnsCompleted
          ? { providerCostUsd }
          : {}),
        stopReasons,
        toolsUsed: [...toolsUsed].sort(),
        repeats: [...repeatCounts.entries()]
          .filter(([, count]) => count >= REPEAT_REPORT_FLOOR)
          .map(([key, count]) => ({ key, count }))
          .sort((a, b) => b.count - a.count),
      },
    };
  } finally {
    // Tear down only after the wrap-up turn: it needs the session and cwd.
    session.destroy();
    if (!opts.keepFixture) fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}
