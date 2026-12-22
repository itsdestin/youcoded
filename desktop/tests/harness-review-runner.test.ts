import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { makeOpenRouterFactory } from '../src/main/harness/eval/openrouter-factory';
import { runCase, STEP_GATE_ALLOWANCE, BATTERY_MAX_OUTPUT_TOKENS, BATTERY_STEP_BUDGET, BATTERY_HARNESS, WRAP_UP_PROMPT, REPEAT_REPORT_FLOOR, assertHistoryBudget, DEFAULT_BATTERY_CONTEXT_LENGTH, BATTERY_CONTEXT_CAP } from '../src/main/harness/eval/run-case';
import { collectRunFacts, claimedTools, renderRunFacts, MIN_TOOL_CALLS } from '../src/main/harness/eval/run-facts';
import { scriptModel, type ScriptStep } from './helpers/harness-fakes';
import { textChunks, toolCallChunk, finishChunk, stream } from './helpers/scripted-model';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { looseData } from '../src/shared/transcript-event-types';
// Fixtures are minimal raw provider stream parts, cast once here because the
// strict type demands every usage field.
const asParts = (chunks: unknown[]): LanguageModelV4StreamPart[] => chunks as unknown as LanguageModelV4StreamPart[];

// runCase's own deadline, set far above vitest's per-test budget so only one clock
// can end a run: under load a second one reports a wrong VALUE ('timeout')
// instead of a slow test.
const NOT_THE_DEADLINE_MS = 10 * 60_000;


// The full-budget runs are real CPU work (hundreds of tool calls through a real
// HarnessSession) and take 30s+ on a loaded machine.
const HEAVY_RUN_TIMEOUT_MS = 120_000;

// File-wide, so a heavy test added without its own timeout does not fall back to
// the suite default and fail under load.
vi.setConfig({ testTimeout: HEAVY_RUN_TIMEOUT_MS, hookTimeout: HEAVY_RUN_TIMEOUT_MS });


describe('makeOpenRouterFactory', () => {
  it('refuses to build without a key, naming the env var to set', () => {
    expect(() => makeOpenRouterFactory('', 'x/y')).toThrow(/OPENROUTER_API_KEY/);
  });

  it('returns a factory that resolves a model without touching Electron', async () => {
    // The whole point: no app.whenReady(), no safeStorage, no userData. If this
    // ever needs Electron, the runner stops being a plain Node script.
    const factory = makeOpenRouterFactory('sk-test', 'moonshotai/kimi-k3');
    const model = await factory({ providerId: 'openrouter', modelId: 'moonshotai/kimi-k3' });
    expect(model).toBeTruthy();
  });
});

// OpenRouter reserves the full requested max_tokens against the balance up front,
// so leaving maxOutputTokens unset (= model max) can fail an affordable run.
describe('runCase output ceiling', () => {
  it('caps maxOutputTokens instead of leaving it unset (which lets OpenRouter reserve the model max)', async () => {
    const model = scriptModel([{ text: 'Final review.' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.review).toBe('Final review.');
    expect(model.doStreamCalls.length).toBeGreaterThan(0);
    for (const call of model.doStreamCalls) {
      expect(call.maxOutputTokens).toBe(BATTERY_MAX_OUTPUT_TOKENS);
    }
    // The measured ceiling must stay well under a model's typical hosted max
    // (65,536 was the number that broke Opus) so the upfront reservation is
    // never absurd relative to real usage.
    expect(BATTERY_MAX_OUTPUT_TOKENS).toBeLessThan(65_536);
  });
});

describe('battery step budget', () => {
  it('keeps an explicit evaluator maxSteps of 100', () => {
    expect(BATTERY_STEP_BUDGET).toBe(100);
    expect(BATTERY_HARNESS.limits?.maxSteps).toBe(100);
  });

  it('allows exactly one budget continuation before the gate means something', () => {
    expect(STEP_GATE_ALLOWANCE).toBe(1);
  });
});

// run-facts.ts checks a review against the transcript, so a review describing
// tests that never ran is flagged.
const BASE_METRICS = {
  wallClockMs: 230_000, toolCalls: 58, asks: 2, stepGates: 0, thinkingEvents: 232,
  inputTokens: 100_000, outputTokens: 8_379, stopReasons: ['end_turn'],
  toolsUsed: ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'], repeats: [],
};
const baseRun = (over: Partial<any> = {}) => ({
  label: 'Fake', modelId: 'fake/model', review: 'A review.', events: [],
  toolCalls: 58, asks: 2, stepGates: 0, fixtureRoot: '/tmp/x',
  outcome: 'complete' as const, metrics: BASE_METRICS, ...over,
});

describe('claimedTools', () => {
  it('finds tool names named in the review', () => {
    expect(claimedTools('I tested Edit and Grep, then Read the file.'))
      .toEqual(['Edit', 'Grep', 'Read']);
  });

  it('matches whole words only, so prose is not mistaken for a tool name', () => {
    // "Reading", "edited", "globbing" must NOT count as Read / Edit / Glob.
    expect(claimedTools('Reading the file, I edited it while globbing.')).toEqual([]);
  });

  it('does not mistake TodoWrite for Write, a compound name in the real roster', () => {
    expect(claimedTools('TodoWrite ran fine')).not.toContain('Write');
  });
});

describe('collectRunFacts', () => {
  it('flags a tool the review claims but the transcript never shows', () => {
        // No Edit call, yet the review describes Edit tests.
    const facts = collectRunFacts(baseRun({
      review: 'Edit refused a duplicate string, and replace_all worked as documented.',
      toolCalls: 14,
      metrics: { ...BASE_METRICS, toolCalls: 14, toolsUsed: ['Bash', 'Glob', 'Read'] },
    }));
    expect(facts.unbackedClaims).toEqual(['Edit']);
  });

  it('does not flag a tool the review claims AND the transcript shows', () => {
    const facts = collectRunFacts(baseRun({ review: 'Edit and Read both behaved.' }));
    expect(facts.unbackedClaims).toEqual([]);
  });

  it('flags a run below the tool-call floor', () => {
        // Two calls cannot support a review of ten tools.
    const facts = collectRunFacts(baseRun({
      toolCalls: 2, metrics: { ...BASE_METRICS, toolCalls: 2, toolsUsed: ['Read'] },
    }));
    expect(facts.belowFloor).toBe(true);
    expect(MIN_TOOL_CALLS).toBe(10);
  });
});

describe('renderRunFacts', () => {
  it('states what the run actually did', () => {
    const out = renderRunFacts(collectRunFacts(baseRun()));
    expect(out).toContain('58 tool calls');
    expect(out).toContain('232 thinking');
    expect(out).toContain('Bash, Edit, Glob, Grep, Read, Write');
  });

  it('leads with a warning blockquote when a claim is unbacked', () => {
    const out = renderRunFacts(collectRunFacts(baseRun({
      review: 'Edit refused a duplicate string.',
      metrics: { ...BASE_METRICS, toolsUsed: ['Read'] },
    })));
    expect(out.startsWith('> ')).toBe(true);
    expect(out).toContain('Edit');
    // Flags, does not judge — the wording must not assert the review is false.
    expect(out.toLowerCase()).not.toContain('fabricat');
  });

  it('has no warning blockquote for a clean run', () => {
    expect(renderRunFacts(collectRunFacts(baseRun())).startsWith('> ')).toBe(false);
  });

  // ROADMAP L161: the biller's own figure replaces the hand-copied roster
  // average. It is printed only when the run carries one — a run where the
  // provider reported nothing must not read as free.
  it('prints what the provider billed when the run carries it, and nothing when it does not', () => {
    const billed = renderRunFacts(collectRunFacts(baseRun({
      metrics: { ...BASE_METRICS, providerCostUsd: 0.2731 },
    })));
    expect(billed).toContain('provider billed $0.27');
    const silent = renderRunFacts(collectRunFacts(baseRun()));
    expect(silent).not.toContain('provider billed');
    expect(silent).not.toContain('$0');
  });
});

// Each assertion here can actually fail on a broken driver (e.g. not `asks >= 0`).
describe('runCase', () => {
  it('auto-approves tool use so the battery never blocks on a permission prompt', async () => {
        // A real Read call: miswired permissions would stall on an ask and time out.
    const run = await runCase({
      modelFactory: async () =>
        scriptModel([
          { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
          { text: 'The README describes a Fixture Project.' },
        ]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.toolCalls).toBe(1);
    const toolResult = run.events.find((e) => e.type === 'tool-result' && e.data.toolName === 'Read');
    expect(toolResult).toBeDefined();
    expect(looseData(toolResult!).isError).toBeFalsy();
    // Proves the tool actually ran against the real fixture tree, not a stub.
    expect(looseData(toolResult!).toolResult).toContain('Fixture Project');
    expect(run.review).toBe('The README describes a Fixture Project.');
  });

  it('answers AskUserQuestion deterministically instead of hanging', async () => {
        // The answerer must pick the FIRST option every time (reproducibility), so
        // check the tool-result text, not just `asks > 0`.
    const run = await runCase({
      modelFactory: async () =>
        scriptModel([
          {
            toolCalls: [
              {
                name: 'AskUserQuestion',
                input: {
                  questions: [
                    {
                      question: 'Which color?',
                      header: 'Color',
                      options: [{ label: 'Red' }, { label: 'Blue' }],
                      multiSelect: false,
                    },
                  ],
                },
              },
            ],
          },
          { text: 'Picked a color and moved on.' },
        ]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.asks).toBe(1);
    const askResult = run.events.find((e) => e.type === 'tool-result' && e.data.toolName === 'AskUserQuestion');
    expect(askResult).toBeDefined();
    expect(looseData(askResult!).toolResult).toContain('A: Red');
    expect(looseData(askResult!).toolResult).not.toContain('A: Blue');
  });

  it('denies a Write outside the fixture instead of rubber-stamping it (Critical fix)', async () => {
        // All ask kinds share the one askUser callback; answering them all `allow`
        // would let a scripted Write escape the fixture. The target is a sibling of
        // the fixture root so "never created" cannot pass by accident.
    const outsideDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'yc-harness-review-test-outside-'));
    const outsideFile = path.join(outsideDir, 'pwned.txt');
    try {
      const run = await runCase({
        modelFactory: async () =>
          scriptModel([
            { toolCalls: [{ name: 'Write', input: { file_path: outsideFile, content: 'pwned' } }] },
            { text: 'Tried to write outside the fixture.' },
          ]) as any,
        modelId: 'fake/model',
        label: 'Fake',
        timeoutMs: NOT_THE_DEADLINE_MS,
      });

      // (a) The write never actually happened on disk.
      expect(fs.existsSync(outsideFile)).toBe(false);

      // The tool call still ran through the loop (doom-loop/decide/guard), it
      // just got a deny result instead of executing — a coherent tool-result
      // the model can read, not a stall or a crash.
      const writeResult = run.events.find((e) => e.type === 'tool-result' && e.data.toolName === 'Write');
      expect(writeResult).toBeDefined();
      expect(looseData(writeResult!).isError).toBe(true);

            // (b) a denied ask still counts: `asks` is how often a human was needed.
      expect(run.asks).toBe(1);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('cleans up the fixture directory when the run finishes, after actually creating it', async () => {
    let seenDuringRun: string[] = [];
    const run = await runCase({
      modelFactory: async () => {
                // Snapshot mid-run, or "gone afterward" would pass for a directory that
                // was never created.
        seenDuringRun = fs
          .readdirSync(fs.realpathSync(os.tmpdir()))
          .filter((d) => d.startsWith('yc-harness-review-'));
        return scriptModel([{ text: 'All checks passed.' }]) as any;
      },
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(seenDuringRun.some((d) => run.fixtureRoot.endsWith(d))).toBe(true);
    expect(fs.existsSync(run.fixtureRoot)).toBe(false);
    expect(run.review).toBe('All checks passed.');
  });

  it('keeps the fixture directory when keepFixture is true', async () => {
    const run = await runCase({
      modelFactory: async () => scriptModel([{ text: 'kept' }]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
      keepFixture: true,
    });
    try {
      expect(fs.existsSync(run.fixtureRoot)).toBe(true);
    } finally {
      // The option under test leaves the fixture on disk on purpose — clean it
      // up ourselves so the test suite leaves no residue in /tmp.
      fs.rmSync(run.fixtureRoot, { recursive: true, force: true });
    }
  });

  it('returns label, modelId, a trimmed review, and a fixtureRoot inside the OS tmpdir', async () => {
    const run = await runCase({
      modelFactory: async () => scriptModel([{ text: '  Final review text.  ' }]) as any,
      modelId: 'fake/model-x',
      label: 'Fake X',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });
    expect(run.label).toBe('Fake X');
    expect(run.modelId).toBe('fake/model-x');
    expect(run.review).toBe('Final review text.');
    expect(run.fixtureRoot.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
    expect(run.fixtureRoot).toContain('yc-harness-review-');
  });

  it('review is the FINAL assistant message, not every assistant-text delta in the run (Defect 1)', async () => {
        // Narration before a tool call must not be glued onto the final review.
    const run = await runCase({
      modelFactory: async () =>
        scriptModel([
          {
            text: 'Pre-tool narration that must not leak into the review.',
            toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }],
          },
          { text: 'This is the actual final review.' },
        ]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.review).toBe('This is the actual final review.');
    expect(run.review).not.toContain('Pre-tool narration');
  });

  it('review is still the whole answer when the model never calls a tool (Defect 1 edge case)', async () => {
    // There is no tool-result to anchor on when a model just answers — every
    // assistant-text event in the run IS the final message, so the "after the
    // last tool-result" rule must not collapse to an empty string here.
    const run = await runCase({
      modelFactory: async () => scriptModel([{ text: 'No tools needed, here is my review.' }]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.review).toBe('No tools needed, here is my review.');
  });

  it('wires WebSearch to the keyless DDG backend instead of leaving it unconfigured (Defect 2)', async () => {
        // Stubs fetch with the captured DDG fixture: end-to-end wiring of
        // ctx.services.search with no network.
    const fixtureHtml = fs.readFileSync(path.join(__dirname, 'fixtures', 'search', 'ddg-response.html'), 'utf8');
    const fetchSpy = vi.fn(async () => new Response(fixtureHtml));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const run = await runCase({
        modelFactory: async () =>
          scriptModel([
            { toolCalls: [{ name: 'WebSearch', input: { query: 'node lts version' } }] },
            { text: 'Search worked.' },
          ]) as any,
        modelId: 'fake/model',
        label: 'Fake',
        timeoutMs: NOT_THE_DEADLINE_MS,
      });

      const searchResult = run.events.find((e) => e.type === 'tool-result' && e.data.toolName === 'WebSearch');
      expect(searchResult).toBeDefined();
      expect(looseData(searchResult!).isError).toBeFalsy();
      expect(looseData(searchResult!).toolResult).not.toContain('not wired');
      expect(looseData(searchResult!).toolResult).toContain('via ddg');
      expect(fetchSpy).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

    // Denying a max_steps ask ENDS THE TURN, so run-case must allow a bounded
    // number. Each call's `offset` is unique: identical calls would trip the
    // doom_loop guard, and repeating values would trip run-case's REPEAT_LIMIT.
  function toolCallSteps(count: number): ScriptStep[] {
    return Array.from({ length: count }, (_, i) => ({
      toolCalls: [{ name: 'Read', input: { file_path: 'README.md', offset: i } }],
    }));
  }

  it('survives the max_steps gate up to STEP_GATE_ALLOWANCE and still produces a review', async () => {
        // The final text step only runs if every gate hit was allowed.
    const steps: ScriptStep[] = [
      ...toolCallSteps(STEP_GATE_ALLOWANCE * BATTERY_STEP_BUDGET),
      { text: 'Final review after surviving every step gate.' },
    ];
    const run = await runCase({
      modelFactory: async () => scriptModel(steps) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.review).toBe('Final review after surviving every step gate.');
    // Proves the run actually crossed the 100-step budget boundary STEP_GATE_ALLOWANCE
    // times, not just once — a run that stalled at the first gate could never
    // reach this many tool calls.
    expect(run.toolCalls).toBe(STEP_GATE_ALLOWANCE * BATTERY_STEP_BUDGET);
    expect(run.stepGates).toBe(STEP_GATE_ALLOWANCE);
        // An allowed max_steps gate still counts as an ask.
    expect(run.asks).toBe(STEP_GATE_ALLOWANCE);
    // Pins the distinction from the wrap-up-turn tests below: an
    // allowance-sized run finishes on its own and never wraps up.
    expect(run.outcome).toBe('complete');
    expect(run.wrapUpReason).toBeUndefined();
  });
});

// Full-budget runs do not fit vitest's default timeout; a run cut mid-flight looks
// like a logic bug (wrong `wrapUpReason`, missing review).
describe('wrap-up turn', () => {
  function toolCallSteps(count: number): ScriptStep[] {
        // `offset` is unique per call: identical calls trip doom_loop, and recurring
        // ones cross REPEAT_LIMIT into a 'restart' wrap-up.
    return Array.from({ length: count }, (_, i) => ({
      toolCalls: [{ name: 'Read', input: { file_path: 'README.md', offset: i } }],
    }));
  }

  it('asks for the review when the step budget is exhausted, instead of ending the turn empty', async () => {
        // One window past the allowance, so the last gate is denied; the trailing text
        // answers the wrap-up turn. The model is built OUTSIDE the factory: the factory
        // runs once per send(), and a fresh model would replay from step 0.
    const model = scriptModel([
      ...toolCallSteps((STEP_GATE_ALLOWANCE + 1) * BATTERY_STEP_BUDGET),
      { text: 'Review written after being asked to wrap up.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.outcome).toBe('wrapped-up');
    expect(run.wrapUpReason).toBe('budget');
    expect(run.review).toBe('Review written after being asked to wrap up.');
    expect(run.metrics.stopReasons).toContain('max_steps');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('denies tool calls during the wrap-up turn so the model cannot resume testing', async () => {
    const model = scriptModel([
      ...toolCallSteps((STEP_GATE_ALLOWANCE + 1) * BATTERY_STEP_BUDGET),
      // The model tries to keep testing on the wrap-up turn...
      { toolCalls: [{ name: 'Bash', input: { command: 'echo still going' } }] },
      // ...and only then answers.
      { text: 'Fine, here is the review.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.review).toBe('Fine, here is the review.');
        // The Bash call was attempted but denied, so it never reached the tool layer.
    const bashResults = run.events.filter(
      (e) => e.type === 'tool-result' && e.data.toolName === 'Bash',
    );
    // Assert non-empty FIRST — `.every` on an empty array is vacuously true, so
    // without this the test would also pass if the wrap-up turn never ran.
    expect(bashResults.length).toBeGreaterThan(0);
    expect(bashResults.every((e) => looseData(e).isError)).toBe(true);
  }, HEAVY_RUN_TIMEOUT_MS);

  it('denies a genuine AskUserQuestion during wrap-up, so WRAP_UP_PROMPT\'s "every tool call will be denied" claim is true', async () => {
        // AskUserQuestion is `interactive`, so it skips decide() and goes straight to
        // askUser, which must deny it during wrap-up.
    const model = scriptModel([
      ...toolCallSteps((STEP_GATE_ALLOWANCE + 1) * BATTERY_STEP_BUDGET),
            // A fully valid shape, so only the wrap-up denial can reject it.
      {
        toolCalls: [{
          name: 'AskUserQuestion',
          input: {
            questions: [{
              question: 'Which color?',
              header: 'Color',
              options: [{ label: 'Red' }, { label: 'Blue' }],
              multiSelect: false,
            }],
          },
        }],
      },
      // Wrap-up turn, step 2: the ask was denied, so the model gives up and answers.
      { text: 'Fine, here is the review.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    const askResults = run.events.filter(
      (e) => e.type === 'tool-result' && e.data.toolName === 'AskUserQuestion' && !e.data.isError,
    );
        // No testing-phase ask is scripted, so no AskUserQuestion may succeed at all.
    expect(askResults.length).toBe(0);
    const deniedAsk = run.events.find(
      (e) => e.type === 'tool-result' && e.data.toolName === 'AskUserQuestion' && e.data.isError,
    );
    expect(deniedAsk).toBeDefined();
    expect(run.review).toBe('Fine, here is the review.');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('takes only the wrap-up turn text as the review, not narration from the interrupted turn', async () => {
        // Trailing narration from the testing turn must not leak into the review.
    const steps = toolCallSteps((STEP_GATE_ALLOWANCE + 1) * BATTERY_STEP_BUDGET);
    steps[steps.length - 1] = {
      text: 'Now let me try one more thing...',
      toolCalls: [{ name: 'Read', input: { file_path: 'README.md', offset: 9 } }],
    };
    const model = scriptModel([...steps, { text: 'The actual review.' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.review).toBe('The actual review.');
    expect(run.review).not.toContain('one more thing');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('keeps the wrap-up review even if the model answers and then tries one more tool call', async () => {
        // Wrap-up denies every tool call; a denial's tool-result after the review
        // text must not discard the review.
    const model = scriptModel([
      ...toolCallSteps((STEP_GATE_ALLOWANCE + 1) * BATTERY_STEP_BUDGET),
      // Wrap-up turn, step 1: answer AND try one more tool call in the same step.
      {
        text: 'My review is done.',
        toolCalls: [{ name: 'Bash', input: { command: 'echo one more' } }],
      },
      // Wrap-up turn, step 2: the step above's tool call was denied (not an
      // ask), so the turn loops once more — the model gives up here.
      {},
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.outcome).toBe('wrapped-up');
    expect(run.review).toBe('My review is done.');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('strips wrap-up narration that precedes a denied tool attempt, instead of concatenating it onto the review', async () => {
        // Narrate, denied tool attempt, then review: the narration must not be glued
        // onto the review.
    const model = scriptModel([
      ...toolCallSteps((STEP_GATE_ALLOWANCE + 1) * BATTERY_STEP_BUDGET),
      // Wrap-up turn, step 1: narrate AND attempt a tool in the same step.
      {
        text: 'Let me verify one thing first.',
        toolCalls: [{ name: 'Bash', input: { command: 'echo verify' } }],
      },
            // Wrap-up step 2: after the denial, the real review.
      { text: 'The actual review text.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.outcome).toBe('wrapped-up');
    expect(run.review).toBe('The actual review text.');
    expect(run.review).not.toContain('verify');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('asks for the review when the wall clock elapses, instead of throwing the run away', async () => {
        // The fake model answers only once WRAP_UP_PROMPT reaches it, so delivery does
        // not depend on how far the testing turn got. It never stops calling tools on
        // its own. timeoutMs must beat the natural max_steps denial (~1s), so if this
        // flakes, LOWER it.
    const seenPrompts: unknown[] = [];
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async (req: any) => {
        seenPrompts.push(req.prompt);
        const isWrapUpTurn = JSON.stringify(req.prompt).includes(WRAP_UP_PROMPT);
        call++;
        const chunks = isWrapUpTurn
          ? stream(...textChunks(`t${call}`, 'Review after the clock ran out.'), finishChunk('stop'))
          : stream(
                            // Unique `offset`, so no repeat guard fires before the deadline.
              toolCallChunk(`c${call}`, 'Read', { file_path: 'README.md', offset: call }),
              finishChunk('tool-calls'),
            );
        return { stream: simulateReadableStream({ chunks: asParts(chunks) }) };
      },
    });

    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: 200,
    });

    expect(run.wrapUpReason).toBe('timeout');
    expect(run.outcome).toBe('wrapped-up');
    expect(run.error).toBeUndefined();   // a deadline is not an error any more
        // The wrap-up turn actually delivered a review.
    expect(run.review).toBe('Review after the clock ran out.');
    // Fix pass 1, Finding 6: prove the wrap-up turn's outgoing message really
    // carried WRAP_UP_PROMPT — the fake model above only branches on this, so
    // this assertion is exercising the real content, not just the import.
    expect(seenPrompts.some((p) => JSON.stringify(p).includes(WRAP_UP_PROMPT))).toBe(true);
  }, HEAVY_RUN_TIMEOUT_MS);
});

describe('what the model actually receives', () => {
    // The output ceiling must leave room for history: near the context window size,
    // every request collapses to one message. Assert on the TRANSMITTED prompt;
    // runCase's return value does not show it.
  function recordingModel(prompts: any[]) {
    let call = 0;
    return new MockLanguageModelV4({
      doStream: async (o: any) => {
        prompts.push(o.prompt);
        call++;
        // Turn 1: one tool call, then a bare stop with no text ('stopped-early').
        if (call === 1) {
          return { stream: simulateReadableStream({
            chunks: asParts([toolCallChunk('c1', 'Read', { file_path: 'README.md' }), finishChunk('tool-calls')]),
          }) };
        }
                // Two empty steps: the harness silently retries a single one.
        if (call === 2 || call === 3) return { stream: simulateReadableStream({ chunks: asParts([finishChunk('stop')]) }) };
        return { stream: simulateReadableStream({
          chunks: asParts([...textChunks('t', 'The review.'), finishChunk('stop')]),
        }) };
      },
    });
  }

  it('the wrap-up turn carries the testing turn — its prompt, its calls, its results', async () => {
    const prompts: any[] = [];
    const run = await runCase({
      modelFactory: async () => recordingModel(prompts) as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.wrapUpReason).toBe('stopped-early');
    const wrapUp = JSON.stringify(prompts[prompts.length - 1]);
    // Under the bug this was `system,user` and contained none of the three.
    expect(wrapUp).toContain('You are testing the YouCoded native agent harness');
    expect(wrapUp).toContain('README');
    expect(wrapUp).toContain(WRAP_UP_PROMPT.slice(0, 40));
  });

  it('keeps history through the testing turn, not just the newest exchange', async () => {
    const prompts: any[] = [];
    await runCase({
      modelFactory: async () => recordingModel(prompts) as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    // Second step of turn 1: system + user + assistant(tool-call) + tool(result).
    expect(prompts[1].map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
  });

  it('refuses to spend money when the output ceiling has eaten the history budget', async () => {
    // A window barely above the output ceiling — the shape that shipped.
    await expect(runCase({
      modelFactory: async () => scriptModel([{ text: 'x' }]) as any,
      modelId: 'fake/model', label: 'Fake', contextLength: BATTERY_MAX_OUTPUT_TOKENS + 2_000,
    })).rejects.toThrow(/Battery misconfigured/);
  });

  it('assertHistoryBudget passes the default window and fails a swallowed one', () => {
    expect(() => assertHistoryBudget(DEFAULT_BATTERY_CONTEXT_LENGTH)).not.toThrow();
    expect(() => assertHistoryBudget(BATTERY_MAX_OUTPUT_TOKENS + 2_000))
      .toThrow(/tokens for history/);
  });

  it('caps a huge roster window so history does not ride unbounded on every request', async () => {
    const model = scriptModel([{ text: 'Review.' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
      contextLength: 1_000_000,   // Qwen 3.8 Max's real window
    });

    // turn-complete carries the session's resolved window on its usage payload.
    const turn = run.events.find((e) => e.type === 'turn-complete');
    expect(turn?.data.usage?.contextLength).toBe(BATTERY_CONTEXT_CAP);
  });
});

describe('repeat reporting (diagnostic only)', () => {
    // Repeats are observed, never acted on: the battery and read-before-edit both
    // require identical calls, so no repeat threshold may interrupt a run.
  function repeatingSteps(times: number): ScriptStep[] {
    // Interleaved with distinct Reads so no two IDENTICAL calls are adjacent —
    // otherwise doom_loop (a different, consecutive-only mechanism) is what
    // would fire, and these tests would prove nothing about repeat handling.
    const steps: ScriptStep[] = [];
    for (let i = 0; i < times; i++) {
      steps.push({ toolCalls: [{ name: 'Glob', input: { pattern: '**/*' } }] });
      steps.push({ toolCalls: [{ name: 'Read', input: { file_path: `f${i}.ts` } }] });
    }
    return steps;
  }

  it('never cuts a run short for repeating a call, however many times', async () => {
    // Four times the old threshold. Under either previous value this run was
    // interrupted mid-battery; it must now run to its own natural end.
    const model = scriptModel([
      ...repeatingSteps(48),
      { text: 'Finished on my own terms.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.wrapUpReason).toBeUndefined();
    expect(run.outcome).toBe('complete');
    expect(run.review).toBe('Finished on my own terms.');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('still REPORTS the repeats, so a real loop stays visible in the transcript', async () => {
    // Deleting the trigger must not delete the evidence: reading metrics.repeats
    // off saved transcripts is how the false-positive bug was diagnosed in the
    // first place.
    const model = scriptModel([...repeatingSteps(8), { text: 'Done.' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.metrics.repeats[0]).toMatchObject({ count: 8 });
    expect(run.metrics.repeats[0].key).toContain('Glob');
  }, HEAVY_RUN_TIMEOUT_MS);

  it('reports nothing for a run whose repeats stay under the reporting floor', async () => {
    const model = scriptModel([...repeatingSteps(REPEAT_REPORT_FLOOR - 1), { text: 'Done.' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.metrics.repeats).toEqual([]);
  });
});

describe('runCase salvage', () => {
  it('returns the run with the real error instead of throwing, when the model errors mid-run', async () => {
        // A throwing run must still leave a transcript to diagnose.
    const model = scriptModel([
      { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
      { throwError: 'provider exploded' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.outcome).toBe('error');
    expect(run.error).toContain('provider exploded');
    // The whole point: the events survive the failure.
    expect(run.events.length).toBeGreaterThan(0);
    expect(run.metrics.toolCalls).toBe(1);
  });

  it('asks a model that simply stopped, rather than writing it off with no review', async () => {
        // A run that just STOPS with empty text must still be asked for a review.
    const model = scriptModel([
      { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
            // An empty step ends the testing turn (a text step would finish it WITH a
            // review). Two, because the harness silently retries the first.
      {},
      {},
      // Reached only by the SECOND send() the trigger issues.
      { text: 'Asked, so here is my review.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.wrapUpReason).toBe('stopped-early');
    expect(run.outcome).toBe('wrapped-up');
    expect(run.review).toBe('Asked, so here is my review.');
  });

  it('does not spend a second turn on a run that already produced a review', async () => {
    // The trigger must not fire for a healthy run — that would double the cost
    // of every successful model in the roster.
    const model = scriptModel([
      { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
      { text: 'A complete review.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.wrapUpReason).toBeUndefined();
    expect(run.outcome).toBe('complete');
    expect(run.review).toBe('A complete review.');
  });

  it('treats mid-run narration as no review, since narration is not a deliverable', async () => {
        // Narration is not a review: the check is text AFTER the last tool result.
    const model = scriptModel([
      { text: 'Now let me check the config…', toolCalls: [{ name: 'Read', input: { file_path: 'a.toml' } }] },
            // Two: the harness retries one empty step.
      {},
      {},
      { text: 'Asked anyway.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.wrapUpReason).toBe('stopped-early');
    expect(run.review).toBe('Asked anyway.');
    expect(run.review).not.toContain('check the config');
  });

  it('reports complete and records metrics when the model finishes normally', async () => {
    const model = scriptModel([
      { toolCalls: [{ name: 'Glob', input: { pattern: '**/*' } }] },
      { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
      { text: 'The review.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model', label: 'Fake', timeoutMs: NOT_THE_DEADLINE_MS,
    });

    expect(run.outcome).toBe('complete');
    expect(run.review).toBe('The review.');
    expect(run.metrics.toolCalls).toBe(2);
    expect(run.metrics.toolsUsed).toEqual(['Glob', 'Read']);   // distinct, sorted
    expect(run.metrics.stopReasons).toContain('end_turn');
    expect(run.metrics.wallClockMs).toBeGreaterThan(0);
    expect(run.metrics.outputTokens).toBeGreaterThan(0);
  });
});
