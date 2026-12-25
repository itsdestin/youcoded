// What the chat shows after a failed reply is retried and the retry goes to a tool: real session, real reducer.
import { describe, it, expect } from 'vitest';
import { HarnessSession } from '../src/main/harness/harness-session';
import { textChunks, toolCallChunk, toolInputChunks, finishChunk, stream, scriptedModel, reasoningChunks } from './helpers/scripted-model';
import { makeOpts, fakeTool } from './helpers/harness-fakes';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { chatReducer } from '../src/renderer/state/chat-reducer';

const failure = Object.assign(new Error('temporary'), { statusCode: 503 });
const args = toolInputChunks('c1', 'Read', '{"file_path":"a"}');
const call = toolCallChunk('c1', 'Read', { file_path: 'a' });

const halfAnswer = textChunks('t', 'HALF_ANSWER');

async function run(first: any[], ...scripts: any[][]) {
  const model = scriptedModel([stream(...first, { type: 'error', error: failure }), ...scripts]);
  const session = new HarnessSession(makeOpts({ retryDelays: [1], tools: [fakeTool('Read')] }), async () => model as any);
  const sid = (session as any).opts.sessionId;
  let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: sid });
  session.on('transcript-event', (e: any) => { for (const a of eventToAction(e, { live: true })) state = chatReducer(state, a); });
  await session.send('go');
  const chat = state.get(sid)!;
  return {
    shown: [...chat.assistantTurns.values()].flatMap((t) => t.segments.map((s) => ('content' in s ? s.content : s.type))),
    cards: [...chat.toolCalls.keys()],
  };
}

describe('a retry that goes to a tool replaces the half-written answer on screen', () => {
  const done = stream(...textChunks('done', 'DONE'), finishChunk('stop'));

  it.each([
    ['thinks first', [...reasoningChunks('r', 'NEW_THOUGHT'), ...args, call], ['NEW_THOUGHT', 'tool-group', 'DONE']],
    ['does not think', [...args, call], ['tool-group', 'DONE']],
  ])('when the arguments stream in and it %s', async (_name, chunks, expected) => {
    const { shown } = await run(halfAnswer, stream(...chunks, finishChunk('tool-calls')), done);
    expect(shown).toEqual(expected);
  });

  it('keeps the half-written answer, with no card, when the retry fails while writing the call', async () => {
    const { shown, cards } = await run(halfAnswer, stream(...args, { type: 'error', error: failure }));
    expect(shown).toEqual(['HALF_ANSWER']);
    expect(cards).toEqual([]);
  });

  it('removes abandoned thinking too, when the failed attempt wrote no words', async () => {
    const { shown } = await run(reasoningChunks('r0', 'OLD_THOUGHT'), stream(...args, call, finishChunk('tool-calls')), done);
    expect(shown).toEqual(['tool-group', 'DONE']);
  });
});
