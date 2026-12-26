// Shared rig for the HarnessSession turn tests (harness-session*.test.ts): an event recorder, a model that plays
// scripted streams in order while recording each request, and the stream shapes the watchdog scenarios need.
// Builders for chunks live in scripted-model.ts and session/tool fakes in harness-fakes.ts; this file only adds
// what several turn files would otherwise each re-invent.
import { vi } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession } from '../../src/main/harness/harness-session';
import type { TranscriptEvent } from '../../src/shared/types';
import type { PermissionDecision } from '../../src/shared/permission-types';
import type { AskRequest, AskDecision } from '../../src/main/harness/permission-broker';
import { makeOpts } from './harness-fakes';
import { stream } from './scripted-model';

export const ALLOW: PermissionDecision = { action: 'allow', denyListed: false };
export const ASK: PermissionDecision = { action: 'ask', denyListed: false };
export const DENY: PermissionDecision = { action: 'deny', denyListed: false };

/** Records every event the session emits, in order. */
export function collect(session: HarnessSession): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  return events;
}
export const typesOf = (events: TranscriptEvent[]) => events.map((e) => e.type);
// WHY: `data` is returned loosely typed. Each event kind has its own data shape, and tests read one field of one
// kind at a time; spelling the exact shape at every read would add more casts than checks.
export type LooseEvent = Omit<TranscriptEvent, 'data'> & { data: any };
export const ofType = <T extends TranscriptEvent['type']>(events: TranscriptEvent[], type: T): LooseEvent[] => events.filter((e) => e.type === type);
export const stopReasonOf = (events: TranscriptEvent[]) => events.filter((e) => e.type === 'turn-complete').at(-1)?.data.stopReason;

/** A model that plays the given streams in order (the last one repeats a clean stop once they run out), recording
 *  each request so a test can read what the model was actually sent. */
export function playing(prompts: any[], ...scripts: any[][]) {
  let i = 0;
  return new MockLanguageModelV4({ doStream: async (o: any) => {
    prompts.push(o);
    return { stream: simulateReadableStream({ chunks: scripts[i++] ?? stream({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } }) }) };
  } });
}

/** A fresh session over `model`, with the event log attached. */
export function rig(model: any, over: Parameters<typeof makeOpts>[0] = {}) {
  const session = new HarnessSession(makeOpts(over), async () => model as any);
  return { session, events: collect(session) };
}

/** Runs one user turn to its end. */
export async function runTurn(model: any, over: Parameters<typeof makeOpts>[0] = {}, text = 'go') {
  const r = rig(model, over);
  await r.session.send(text);
  return r;
}

/** An ask handler that answers every question the same way and remembers what was asked. */
export function answering(answer: AskDecision | ((r: AskRequest) => AskDecision)) {
  return vi.fn(async (r: AskRequest): Promise<AskDecision> => (typeof answer === 'function' ? answer(r) : answer));
}

/** Every tool-call in the model's history has a matching tool-result: a dangling call would make the provider
 *  reject the next request. */
export function expectPaired(session: HarnessSession) {
  const calls = new Set<string>(); const results = new Set<string>();
  for (const m of (session as any).history as any[]) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part?.type === 'tool-call') calls.add(part.toolCallId);
      if (part?.type === 'tool-result') results.add(part.toolCallId);
    }
  }
  return { calls: [...calls].sort(), results: [...results].sort() };
}

// ---- streams for the watchdog scenarios -----------------------------------------------------------------

/** Emits its chunks, then deliberately never closes: the provider that went silent. */
export function hangingStream(...chunks: any[]) {
  return new ReadableStream({
    start(controller) {
      for (const c of [{ type: 'stream-start', warnings: [] }, ...chunks]) controller.enqueue(c);
    },
  });
}
/** A normal completing stream. */
export function completingStream(...chunks: any[]) {
  return simulateReadableStream({ chunks: stream(...chunks) });
}
/** One stream per request: attempt 0 gets makers[0], the retry makers[1], and so on (the last repeats). */
export function modelFromStreams(makers: Array<() => ReadableStream>) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => ({ stream: makers[Math.min(call++, makers.length - 1)]() }),
  });
}
/** A stream that emits its chunks and can later be fed more on the SAME connection. */
export function wakeableStream(...chunks: any[]) {
  let controller!: ReadableStreamDefaultController<any>;
  const made = new ReadableStream({
    start(c) {
      controller = c;
      for (const chunk of [{ type: 'stream-start', warnings: [] }, ...chunks]) c.enqueue(chunk);
    },
  });
  return { controller: () => controller, make: () => made };
}
