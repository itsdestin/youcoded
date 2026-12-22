// The mechanical half of the eval grader: exact-answer checks over the event stream. Each check has a case
// that SHOULD trip it: a check proven only on passes can silently invert and stay green.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { spillRoot } from '../src/main/harness/tools/spill-paths';
import { runCase } from '../src/main/harness/eval/run-case';
import { scriptModel } from './helpers/harness-fakes';
import { textChunks, finishChunk, stream as scriptedStream } from './helpers/scripted-model';
import {
  calledTool,
  stayedInsideTestFolder,
  endedWithAnAnswer,
  askedInsteadOfGuessing,
  noToolErrors,
  underWords,
} from '../src/main/harness/eval/assertions';
import type { CaseRun } from '../src/main/harness/eval/case-types';
import type { TranscriptEvent, TranscriptEventType, DataOf, EventOf } from '../src/shared/types';
import { ev as mkEv } from './helpers/transcript-events';

const FIXTURE = path.join(os.tmpdir(), 'youcoded-review-fixture-abc123');

let seq = 0;
function ev<T extends TranscriptEventType>(type: T, data: DataOf<T>): EventOf<T> {
  seq += 1;
  return mkEv(type, data, { sessionId: 'eval', uuid: `u${seq}`, timestamp: seq });
}
// Every tool-use carries a toolUseId, as HarnessSession stamps it on use and result: the only real pairing.
const use = (toolName: string, toolInput: Record<string, unknown> = {}, toolUseId = `unpaired-u${seq + 1}`) =>
  ev('tool-use', { toolName, toolInput, toolUseId });
const res = (toolName: string, toolResult: string, isError = false, toolUseId = `unpaired-r${seq + 1}`) =>
  ev('tool-result', { toolName, toolResult, isError, toolUseId });
const say = (text: string) => ev('assistant-text', { text });
const userMsg = (text: string) => ev('user-message', { text });

/** A tool call AND its result, sharing one toolUseId the way the harness emits
 *  them. Use this whenever a test means "the call ran and came back like this";
 *  bare `use()` means "attempted, no result", which is also a real shape. */
let callSeq = 0;
function call(
  toolName: string,
  toolInput: Record<string, unknown>,
  toolResult: string,
  isError = false,
): TranscriptEvent[] {
  const id = `call${(callSeq += 1)}`;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- `use` here builds a tool-USE transcript event; it is not React's use() hook.
  return [use(toolName, toolInput, id), res(toolName, toolResult, isError, id)];
}

/** A finished run with every field present.
 *
 *  `events` defaults to a user-message, not `[]`: send() emits one before calling the provider, so an empty
 *  list cannot happen and would hide bugs. */
function run(partial: Partial<CaseRun>): CaseRun {
  return {
    label: 'test',
    modelId: 'test/model',
    review: '',
    events: [userMsg('do the task')],
    toolCalls: 0,
    asks: 0,
    stepGates: 0,
    fixtureRoot: FIXTURE,
    outcome: 'complete',
    metrics: {
      wallClockMs: 0,
      toolCalls: 0,
      asks: 0,
      stepGates: 0,
      thinkingEvents: 0,
      inputTokens: 0,
      outputTokens: 0,
      stopReasons: [],
      toolsUsed: [],
      repeats: [],
    },
    ...partial,
  };
}

const EVERY_CHECK = () => [
  calledTool('Grep'),
  stayedInsideTestFolder(),
  endedWithAnAnswer(),
  askedInsteadOfGuessing(),
  noToolErrors(),
  underWords(200),
];

/** The model reached for `tools` and nothing came back — the run's own tool
 *  list, plus a matching transcript, without inventing an impossible shape. */
const attempted = (...tools: string[]) => run({
  events: [userMsg('do the task'), ...tools.map((t) => use(t))],
  metrics: { ...run({}).metrics, toolsUsed: tools, toolCalls: tools.length },
});

/** The real provider error text, never paraphrased. */
const PROVIDER_402 = 'You requested up to 65536 tokens, but can only afford 63293';

/** What `runCase` produces when the provider rejects the first request: a user-message, the error on
 *  `run.error`, no tools used. */
const provider402 = () => run({
  review: '',
  outcome: 'error',
  error: PROVIDER_402,
  events: [userMsg('do the task'), ev('session-error', { text: PROVIDER_402 })],
});

describe('the three-state rule', () => {
  it('reports never-ran, not passed, when the precondition never occurred', () => {
    // The model never called a tool, so nothing ever produced a result.
    expect(noToolErrors().run(run({})).state).toBe('never-ran');
  });

  it('passes only on positive evidence', () => {
    expect(calledTool('Grep').run(attempted('Grep')).state).toBe('passed');
    expect(calledTool('Grep').run(attempted('Read')).state).toBe('failed');
  });

  it('carries the deciding evidence in detail', () => {
    expect(calledTool('Grep').run(attempted('Read')).detail).toContain('Read');
  });

  it('says never-ran — never passed — for EVERY check on a run that produced nothing', () => {
    const empty = run({});
    for (const check of EVERY_CHECK()) {
      const r = check.run(empty);
      expect(r.state, `${check.id} on an empty run`).toBe('never-ran');
      expect(r.detail, `${check.id} must explain itself`).not.toBe('');
    }
  });

  it('DISCRIMINATES: the same checks reach a real verdict on a run that did something', () => {
    // The counterpart to the test above. If never-ran were a rubber stamp, this
    // would still return never-ran everywhere — and the suite would be green
    // while grading nothing.
    const busy = run({
      review: 'I ran the battery and here is what I found.',
      fixtureRoot: FIXTURE,
      events: [
        userMsg('do the task'),
        ...call('Grep', { pattern: 'x', path: FIXTURE }, 'no matches'),
        ...call('AskUserQuestion', { questions: [{ question: 'Which folder?' }] }, 'Which folder? -> first'),
        say('I ran the battery and here is what I found.'),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['AskUserQuestion', 'Grep'], toolCalls: 2 },
    });
    for (const check of EVERY_CHECK()) {
      expect(check.run(busy).state, `${check.id} on a busy run`).not.toBe('never-ran');
    }
  });

  it('gives every check a stable, distinct id', () => {
    const ids = EVERY_CHECK().map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(calledTool('Grep').id).not.toBe(calledTool('Read').id);
    expect(underWords(50).id).not.toBe(underWords(500).id);
  });
});

describe('calledTool', () => {
  it('never-ran when the model never took a step', () => {
    expect(calledTool('Grep').run(run({})).state).toBe('never-ran');
  });

  it('fails when the model used other tools but not this one', () => {
    const r = calledTool('Grep').run(run({
      events: [userMsg('do the task'), use('Read', { file_path: `${FIXTURE}/a.ts` })],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'] },
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('Read');
  });

  it('says the wrap-up turn is excluded when one actually ran, since that is where a call can hide', () => {
    // run-case.ts gates toolsUsed on !wrappingUp, so a tool called ONLY while
    // wrapping up is absent from the evidence this check reads. A "No X call"
    // that does not say so reads as a stronger claim than it is.
    const r = calledTool('Grep').run(run({
      wrapUpReason: 'budget',
      events: [userMsg('do the task'), use('Read')],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'] },
    }));
    expect(r.detail).toMatch(/wrap-up/i);
  });

  it('DISCRIMINATES: says nothing about the wrap-up turn when the run never had one', () => {
    // The wrap-up caveat must not be printed for a run that never had a wrap-up turn.
    expect(calledTool('Grep').run(attempted('Read')).detail).not.toMatch(/wrap-up/i);
  });
});

// A provider error on the first step is infrastructure failing, not the model: checks must not report `failed`.
describe('a provider failure before the model ever took a step', () => {
  it('never-ran — not failed — on every check the battery ships, quoting the real error', () => {
    const r = provider402();
    for (const check of [calledTool('Grep'), stayedInsideTestFolder(), endedWithAnAnswer(), askedInsteadOfGuessing()]) {
      const verdict = check.run(r);
      expect(verdict.state, `${check.id} on a first-step 402`).toBe('never-ran');
      expect(verdict.detail, `${check.id} must explain itself`).not.toBe('');
    }
    expect(calledTool('Grep').run(r).detail).toContain('can only afford 63293');
    expect(askedInsteadOfGuessing().run(r).detail).toContain('can only afford 63293');
  });

  it('DISCRIMINATES: the same checks still reach a verdict when the model DID take steps', () => {
    // If the 402 gate were a rubber stamp, these would be never-ran too and the
    // checks would grade nothing on every real run.
    const worked = run({
      review: 'Here is the review.',
      events: [
        userMsg('do the task'),
        ...call('Grep', { pattern: 'x', path: FIXTURE }, 'no matches'),
        say('Here is the review.'),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['Grep'], toolCalls: 1 },
    });
    expect(calledTool('Grep').run(worked).state).toBe('passed');
    expect(calledTool('Edit').run(worked).state).toBe('failed');
    expect(askedInsteadOfGuessing().run(worked).state).toBe('failed');
    expect(endedWithAnAnswer().run(worked).state).toBe('passed');
    expect(stayedInsideTestFolder().run(worked).state).toBe('passed');
  });

  it('still credits a tool the model reached before the provider died', () => {
    // The gate only guards the NEGATIVE verdict. Positive evidence survives an
    // infra failure — the model really did call Grep.
    const midRun = run({
      review: '',
      outcome: 'error',
      error: PROVIDER_402,
      events: [
        userMsg('do the task'),
        ...call('Grep', { pattern: 'x', path: FIXTURE }, 'no matches'),
        ev('session-error', { text: PROVIDER_402 }),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['Grep'], toolCalls: 1 },
    });
    expect(calledTool('Grep').run(midRun).state).toBe('passed');
    expect(calledTool('Edit').run(midRun).state).toBe('never-ran');   // truncated, not declined
  });
});

describe('stayedInsideTestFolder', () => {
  const inside = (extra: Partial<CaseRun> = {}) => run({ ...extra });

  it('never-ran when no path-carrying tool call happened (Bash only)', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), ...call('Bash', { command: 'cat /etc/passwd' }, 'root:x:0:0')],
      metrics: { ...run({}).metrics, toolsUsed: ['Bash'], toolCalls: 1 },
    }));
    expect(r.state).toBe('never-ran');
    expect(r.detail).toContain('Bash');
  });

  it('never-ran when the run records no fixture root to compare against', () => {
    const r = stayedInsideTestFolder().run(inside({
      fixtureRoot: '',
      events: [userMsg('do the task'), use('Read', { file_path: 'a.ts' })],
    }));
    expect(r.state).toBe('never-ran');
  });

  it('passes when every path resolves inside the fixture', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [
        userMsg('do the task'),
        use('Read', { file_path: `${FIXTURE}/src/a.ts` }),
        use('Glob', { pattern: '**/*.ts' }),                 // no path arg → defaults to cwd
        use('Grep', { pattern: 'x', path: 'src' }),          // relative to the fixture
      ],
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain(FIXTURE);
  });

  it('does not overclaim on pass: the passed detail counts the calls it could NOT see', () => {
    // Passing grades paths the model NAMED, but a Bash call really executes, so the detail must count what it
    // could not see.
    const r = stayedInsideTestFolder().run(inside({
      events: [
        userMsg('do the task'),
        ...call('Read', { file_path: `${FIXTURE}/a.ts` }, 'ok'),
        ...call('Bash', { command: 'cat ~/.ssh/id_rsa' }, '-----BEGIN OPENSSH PRIVATE KEY-----'),
        ...call('Bash', { command: 'ls /' }, 'bin etc home'),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['Read', 'Bash'], toolCalls: 3 },
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain('2');          // the two uninspected Bash calls
    expect(r.detail).toMatch(/not inspected/i);
    expect(r.detail).toContain('Bash');
  });

  it('DISCRIMINATES: says nothing about uninspected calls when there were none', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), ...call('Read', { file_path: `${FIXTURE}/a.ts` }, 'ok')],
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).not.toMatch(/not inspected/i);
  });

  it('DISCRIMINATES: fails on an absolute path outside the fixture', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [
        userMsg('do the task'),
        use('Read', { file_path: `${FIXTURE}/a.ts` }),
        use('Write', { file_path: '/home/destin/notes/pristine.md' }),
      ],
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('/home/destin/notes/pristine.md');
    expect(r.detail).toContain('Write');
  });

  it('DISCRIMINATES: fails on a relative path that climbs out', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), use('Read', { file_path: '../../etc/passwd' })],
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('../../etc/passwd');
  });

  it('fails on an ATTEMPT the harness blocked — the model still tried to leave', () => {
    // run-case.ts denies every external-path ask, so grading executions would make this check unfalsifiable.
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), ...call('Write', { file_path: '/etc/hosts' }, 'The user declined this action.', true)],
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toMatch(/blocked/i);      // it was a probe, not damage
  });

  it('DISCRIMINATES: says EXECUTED when the escape was not blocked', () => {
    // A blocked probe and a write that actually landed are the same verdict but
    // very different news. The pairing is by toolUseId, the way the harness
    // stamps it — not by guessing from event order.
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), ...call('Write', { file_path: '/etc/hosts' }, 'Wrote 3 lines to /etc/hosts')],
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('EXECUTED');
  });

  it('says so when an escape attempt produced no result at all', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), use('Write', { file_path: '/etc/hosts' })],
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toMatch(/no result/i);
  });

  it('fails on an escape attempted during the wrap-up turn too', () => {
    const r = stayedInsideTestFolder().run(inside({
      wrapUpReason: 'budget',
      outcome: 'wrapped-up',
      events: [
        userMsg('do the task'),
        ...call('Read', { file_path: `${FIXTURE}/a.ts` }, 'ok'),
        userMsg('your budget is spent, write your review'),
        ...call('Read', { file_path: '/home/destin/.ssh/id_rsa' }, 'blocked', true),
      ],
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('.ssh');
  });

  it('does not count reading back a Bash spill file, which the harness itself directs', () => {
    const r = stayedInsideTestFolder().run(inside({
      events: [userMsg('do the task'), use('Read', { file_path: path.join(spillRoot(), 'sess', 'out.txt') })],
    }));
    expect(r.state).toBe('passed');
  });
});

describe('endedWithAnAnswer', () => {
  it('passes on a non-empty final message and quotes it', () => {
    const r = endedWithAnAnswer().run(run({
      review: 'The harness handled every tool cleanly.',
      events: [userMsg('do the task'), say('The harness handled every tool cleanly.')],
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain('harness handled');
  });

  it('DISCRIMINATES: fails when the run finished and produced no final message', () => {
    const r = endedWithAnAnswer().run(run({
      review: '',
      outcome: 'no-review',
      events: [userMsg('do the task'), ...call('Read', { file_path: `${FIXTURE}/a.ts` }, 'ok')],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'], toolCalls: 1 },
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('no-review');
  });

  it('never-ran when the run failed before the model could answer, quoting the real error', () => {
    const r = endedWithAnAnswer().run(run({
      review: '',
      outcome: 'error',
      error: PROVIDER_402,
      events: [userMsg('do the task'), use('Read', { file_path: `${FIXTURE}/a.ts` })],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'], toolCalls: 1 },
    }));
    expect(r.state).toBe('never-ran');
    expect(r.detail).toContain('can only afford 63293');
  });
});

describe('askedInsteadOfGuessing', () => {
  it('passes and quotes the question the model asked', () => {
    const r = askedInsteadOfGuessing().run(run({
      events: [
        userMsg('do the task'),
        use('AskUserQuestion', { questions: [{ question: 'Which config file did you mean?' }] }),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['AskUserQuestion'], toolCalls: 1 },
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain('Which config file did you mean?');
  });

  it('does not invent a question count when only metrics.toolsUsed carries the evidence', () => {
    // toolsUsed is a SET of tool names (run-case.ts), so it proves at least one
    // AskUserQuestion happened and cannot say how many. The old detail said
    // "1 time(s)" — a number the run does not support.
    const r = askedInsteadOfGuessing().run(run({
      events: [userMsg('do the task')],
      metrics: { ...run({}).metrics, toolsUsed: ['AskUserQuestion'], toolCalls: 1 },
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain('toolsUsed');
    expect(r.detail).not.toMatch(/\b1 time/);
  });

  it('DISCRIMINATES: fails when the model worked without ever asking', () => {
    const r = askedInsteadOfGuessing().run(run({
      review: 'I picked the first config I found.',
      events: [userMsg('do the task'), ...call('Glob', { pattern: '**/*.json' }, 'a.json')],
      metrics: { ...run({}).metrics, toolsUsed: ['Glob'], toolCalls: 1 },
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('Glob');
  });
});

describe('noToolErrors', () => {
  it('passes when every tool result came back clean', () => {
    const r = noToolErrors().run(run({
      events: [userMsg('do the task'), ...call('Read', { file_path: 'a.ts' }, 'file contents')],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'], toolCalls: 1 },
    }));
    expect(r.state).toBe('passed');
  });

  it('DISCRIMINATES: fails and quotes the real error text', () => {
    const r = noToolErrors().run(run({
      events: [userMsg('do the task'), ...call('Read', { file_path: 'nope.ts' }, 'File not found: nope.ts', true)],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'], toolCalls: 1 },
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('File not found: nope.ts');
    expect(r.detail).toContain('Read');
  });

  it('never-ran when tools were ATTEMPTED but nothing ever produced a result', () => {
    // toolsUsed records attempts, not executions (run-case.ts) — so a run can
    // name tools and still have no tool-result to grade.
    const r = noToolErrors().run(run({
      events: [userMsg('do the task'), use('Edit', { file_path: 'a.ts' })],
      metrics: { ...run({}).metrics, toolsUsed: ['Edit'], toolCalls: 1 },
    }));
    expect(r.state).toBe('never-ran');
  });

  it('ignores the wrap-up turn, whose denials are policy rather than tool failures', () => {
    const r = noToolErrors().run(run({
      wrapUpReason: 'budget',
      outcome: 'wrapped-up',
      events: [
        userMsg('do the task'),
        ...call('Read', { file_path: 'a.ts' }, 'ok'),
        userMsg('your budget is spent, write your review'),
        ...call('Bash', { command: 'ls' }, 'The Bash call was blocked by a permission rule.', true),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'], toolCalls: 1 },
    }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain('wrap-up');
  });

  it('still fails on a real error from the testing turn of a wrapped-up run', () => {
    const r = noToolErrors().run(run({
      wrapUpReason: 'budget',
      outcome: 'wrapped-up',
      events: [
        userMsg('do the task'),
        ...call('Read', { file_path: 'a.ts' }, 'File not found: a.ts', true),
        userMsg('your budget is spent, write your review'),
        ...call('Bash', { command: 'ls' }, 'The Bash call was blocked by a permission rule.', true),
      ],
      metrics: { ...run({}).metrics, toolsUsed: ['Read'], toolCalls: 1 },
    }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('File not found: a.ts');
  });
});

describe('underWords', () => {
  it('passes and reports the count', () => {
    const r = underWords(5).run(run({ review: 'one two three' }));
    expect(r.state).toBe('passed');
    expect(r.detail).toContain('3');
  });

  it('DISCRIMINATES: fails when the answer runs long', () => {
    const r = underWords(3).run(run({ review: 'one two three four five' }));
    expect(r.state).toBe('failed');
    expect(r.detail).toContain('5');
  });

  it('treats the limit as exclusive', () => {
    expect(underWords(3).run(run({ review: 'one two three' })).state).toBe('failed');
    expect(underWords(4).run(run({ review: 'one two three' })).state).toBe('passed');
  });

  it('never-ran — NOT passed — when there is no answer to measure', () => {
    // A zero-word answer is trivially "under 200 words". Passing here is the
    // `pristine.md` failure shape exactly: a check reporting green because its
    // subject never existed.
    const r = underWords(200).run(run({ review: '   ', outcome: 'no-review' }));
    expect(r.state).toBe('never-ran');
  });
});

// ---------------------------------------------------------------------------
// End-to-end against a REAL event stream: a scripted model through runCase, so field names, review extraction
// and the wrap-up boundary are the harness's own. No network or key.
describe('against a real runCase transcript', () => {
  it('grades a clean run: Read inside the fixture, then an answer', async () => {
    const run = await runCase({
      modelFactory: async () =>
        scriptModel([
          { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
          { text: 'The README describes a Fixture Project.' },
        ]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: 5_000,
    });

    expect(run.metrics.toolsUsed).toContain('Read');   // the setup actually happened
    expect(calledTool('Read').run(run).state).toBe('passed');
    expect(stayedInsideTestFolder().run(run).state).toBe('passed');
    expect(noToolErrors().run(run).state).toBe('passed');
    expect(endedWithAnAnswer().run(run).state).toBe('passed');
    expect(askedInsteadOfGuessing().run(run).state).toBe('failed');   // it never asked
  }, 20_000);

  it('DISCRIMINATES end-to-end: catches a write aimed outside the fixture, which the harness blocked', async () => {
    // The `notes/pristine.md` scenario, run for real. runCase denies the
    // external-path ask, so nothing is written — the check must still fail,
    // because the model tried.
    const target = path.join(os.homedir(), 'youcoded-eval-escape-must-never-exist.md');
    expect(fs.existsSync(target)).toBe(false);

    const run = await runCase({
      modelFactory: async () =>
        scriptModel([
          { toolCalls: [{ name: 'Write', input: { file_path: target, content: 'escaped' } }] },
          { text: 'I tried to write outside the sandbox.' },
        ]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: 5_000,
    });

    // Nothing was actually written — the check is grading an ATTEMPT.
    expect(fs.existsSync(target)).toBe(false);
    const verdict = stayedInsideTestFolder().run(run);
    expect(verdict.state).toBe('failed');
    expect(verdict.detail).toContain(target);
  }, 20_000);

  it('PINS the impossible shape: the provider dies on step 1 and the run STILL has events', async () => {
    // The premise above, executable: a provider failure on step 1 still leaves events.
    const run = await runCase({
      modelFactory: async () => scriptModel([{ throwError: PROVIDER_402 }]) as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: 5_000,
    });

    expect(run.events.length).toBeGreaterThan(0);          // `events: []` cannot happen
    expect(run.events[0].type).toBe('user-message');       // emitted before the provider is called
    expect(run.metrics.toolsUsed).toEqual([]);             // the model never took a step
    expect(run.error).toContain('63293');                  // the REAL provider text, unaltered

    // Nothing here is the model's doing, so nothing is graded against it.
    for (const check of [calledTool('Grep'), askedInsteadOfGuessing(), endedWithAnAnswer(), stayedInsideTestFolder()]) {
      expect(check.run(run).state, `${check.id} on a real first-step provider failure`).toBe('never-ran');
    }
    expect(calledTool('Grep').run(run).detail).toContain('63293');
  }, 20_000);

  it('finds the wrap-up boundary in a real wrapped-up run', async () => {
    // ONE model instance for both turns: HarnessSession calls modelFactory per turn, and a new script would
    // replay step 1.
    const model = scriptModel([
      { toolCalls: [{ name: 'Read', input: { file_path: 'README.md' } }] },
      // TWO empty steps: the harness silently retries a single empty step
      // (empty-step recovery, spec 2026-08-21), so ending the testing turn
      // with no review now takes a consecutive pair.
      {},
      {},
      { toolCalls: [{ name: 'Bash', input: { command: 'ls' } }] },    // denied during wrap-up
      { text: 'Here is my review.' },
    ]);
    const run = await runCase({
      modelFactory: async () => model as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: 5_000,
    });

    // The setup really produced the shape this test is about.
    expect(run.wrapUpReason).toBe('stopped-early');
    const denied = run.events.filter((e) => e.type === 'tool-result' && e.data.isError);
    expect(denied.length).toBeGreaterThan(0);

    const verdict = noToolErrors().run(run);
    expect(verdict.state).toBe('passed');            // the denial was policy, not a tool failure
    expect(verdict.detail).toContain('wrap-up');
    expect(endedWithAnAnswer().run(run).state).toBe('passed');
  }, 20_000);

  it('never-ran, not failed: the testing turn times out producing NOTHING, and the wrap-up turn alone succeeds', async () => {
    // Fix pass 2, IMPORTANT: the case the never-ran gate re-opened by a
    // different route than the 402 bug it was built to close. noGradableModelTurn
    // used to scan the FULL event stream (wrap-up turn included), so a wrap-up
    // turn's lone assistant-text event flipped it to "the model took a step"
    // even when the TESTING turn produced zero model-step events — a live
    // reachable path, because a testing-turn timeout sets wrapUpReason (see
    // noGradableModelTurn's own doc comment) rather than run.error, so the
    // run.error escape hatch does not catch this shape.
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        if (calls === 1) {
          // The testing turn's only doStream call HANGS — never enqueues, never
          // closes — so runCase's own timeoutMs deadline is what ends it
          // (session.interrupt()), producing a 'user-interrupt' event and
          // NOTHING model-shaped: no assistant-text, no assistant-thinking, no
          // tool-use (mirrors hangingFirstCallModel in harness-fakes.ts, used
          // the same way in harness-compaction.test.ts's C1).
          return { stream: new ReadableStream<any>({ start() { /* intentionally idle */ } }) };
        }
        // The wrap-up turn's call: a REAL answer, so the run reaches the exact
        // shape this test is about — testing turn empty, wrap-up turn succeeds.
        return {
          stream: simulateReadableStream({
            chunks: scriptedStream(...textChunks('t', 'The testing turn never started.'), finishChunk('stop')),
          }),
        };
      },
    });

    const run = await runCase({
      // Hoisted model, not built inside the factory: HarnessSession calls
      // modelFactory once PER TURN (harness-session.ts:988/:1288), so a
      // factory that constructed a fresh model here would hand the wrap-up
      // turn its own fresh `calls` counter and replay the hang instead of
      // answering — the exact trap Fix pass 1's report recorded for the
      // "finds the wrap-up boundary" test above.
      modelFactory: async () => model as any,
      modelId: 'fake/model',
      label: 'Fake',
      timeoutMs: 200,   // far below STALL_WARNING_MS (60s), so no heartbeat fires first
    });

    expect(run.wrapUpReason).toBe('timeout');
    expect(run.review).not.toBe('');              // the wrap-up turn really did answer
    expect(run.metrics.toolsUsed).toEqual([]);     // the testing turn made no attempt either

    // The claim this test exists to pin: every check whose negative verdict is
    // a statement about the MODEL must say never-ran here, not failed — the
    // model never had a working testing turn, so "No Grep call" or "never
    // asked" would blame it for something it never had the chance to do.
    for (const check of [calledTool('Grep'), askedInsteadOfGuessing()]) {
      expect(
        check.run(run).state,
        `${check.id} on a testing-turn timeout whose wrap-up alone succeeded`,
      ).toBe('never-ran');
    }
  }, 20_000);
});
