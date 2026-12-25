import { describe, it, expect } from 'vitest';
import { runCase } from '../src/main/harness/eval/run-case';
import { BATTERY_PROMPT } from '../src/main/harness/eval/battery';
import { scriptModel, fakeTool, capturingFactory } from './helpers/harness-fakes';
import { ASSISTANT_DEFAULT_BODY } from '../src/main/harness/prompts/assistant-default';
import { collectRunFacts, renderRunFacts } from '../src/main/harness/eval/run-facts';

describe('runCase inputs', () => {
  it('sends the prompt it was given, not the battery prompt', async () => {
    const model = scriptModel([{ text: 'done' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'test/model', label: 'test',
      prompt: 'Just say done.',
      contextLength: 64_000,
    });
    const firstUser = run.events.find((e) => e.type === 'user-message');
    expect(firstUser?.data.text).toBe('Just say done.');
    expect(firstUser?.data.text).not.toContain('battery');
  });

  it('defaults to the battery prompt when none is given', async () => {
    const model = scriptModel([{ text: 'done' }]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'test/model', label: 'test',
      contextLength: 64_000,
    });
    expect(run.events.find((e) => e.type === 'user-message')?.data.text).toBe(BATTERY_PROMPT);
  });

  // toolsUsed cannot discriminate (the event fires for whatever name the model asked), so a fake 'Read' returns
  // a marker for a missing path: with `opts.tools` wired the marker comes back, and with CORE_TOOLS the real
  // Read reports ENOENT.
  it('attaches the tools it was given, not the CORE_TOOLS default', async () => {
    const fakeRead = fakeTool('Read', { onExecute: () => ({ text: 'FAKE_READ_MARKER' }) });
    const model = scriptModel([
      { toolCalls: [{ name: 'Read', input: { file_path: 'does-not-exist.txt' } }] },
      { text: 'done' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'test/model', label: 'test',
      tools: [fakeRead],
      contextLength: 64_000,
    });
    const toolResult = run.events.find((e) => e.type === 'tool-result');
    expect(toolResult?.data.toolResult).toBe('FAKE_READ_MARKER');
  });
});

describe('system prompt assembly', () => {
  it('runs on the real assistant prompt body, not the one-line fallback', async () => {
    const captured: string[] = [];
    const run = await runCase({
      modelFactory: capturingFactory(captured), // records the system prompt it was handed
      modelId: 'test/model', label: 'test', prompt: 'hi', contextLength: 64_000,
    });
    expect(captured[0]).toContain(ASSISTANT_DEFAULT_BODY.slice(0, 60));
    expect(captured[0]).not.toBe('You are a helpful, careful assistant inside YouCoded.');
    expect(run.outcome).toBeDefined();
  });

  it('injects instructions through the real project-instructions path', async () => {
    const captured: string[] = [];
    await runCase({
      modelFactory: capturingFactory(captured),
      modelId: 'test/model', label: 'test', prompt: 'hi', contextLength: 64_000,
      instructions: '# Test rules\n\nAlways say banana.',
    });
    expect(captured[0]).toContain('<project-instructions source="CLAUDE.md">');
    expect(captured[0]).toContain('Always say banana.');
  });

  it('omits the project-instructions block when given none', async () => {
    const captured: string[] = [];
    await runCase({
      modelFactory: capturingFactory(captured),
      modelId: 'test/model', label: 'test', prompt: 'hi', contextLength: 64_000,
    });
    expect(captured[0]).not.toContain('<project-instructions');
  });
});

// Both assertions together: only the default-still-applies line separates "per-task floor" from "floor ignored".
describe('collectRunFacts per-task floor', () => {
  it('uses the per-task floor when one is given', () => {
    const run = { review: '', metrics: { toolCalls: 3, toolsUsed: [] }, outcome: 'complete' } as any;
    expect(collectRunFacts(run, 2).belowFloor).toBe(false);
    expect(collectRunFacts(run).belowFloor).toBe(true); // default 10 still applies
  });
});

// The warning quotes the floor, which renderRunFacts reads from facts.minToolCalls so the two cannot disagree.
describe('renderRunFacts per-task floor', () => {
  const factsWithFloor = (minToolCalls: number) => ({
    review: '', metrics: { toolCalls: 3, toolsUsed: [], asks: 0, stepGates: 0, thinkingEvents: 0, outputTokens: 0, wallClockMs: 0 },
    outcome: 'complete', unbackedClaims: [], belowFloor: true, minToolCalls,
  } as any);

  it('quotes the custom floor recorded on facts, not the default', () => {
    const out = renderRunFacts(factsWithFloor(2));
    expect(out).toContain('below the 2 ');
    expect(out).not.toContain('below the 10 ');
  });

  it('quotes the default floor when facts carries the default', () => {
    const out = renderRunFacts(factsWithFloor(10));
    expect(out).toContain('below the 10 ');
  });
});
