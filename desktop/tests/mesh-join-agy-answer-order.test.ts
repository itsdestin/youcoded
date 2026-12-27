// An answer given on a watching device keeps its order for a built-in or Antigravity question: the program on this device
// reads the ordered answers, so two questions with the same words are not mixed up.
import { describe, it, expect, vi } from 'vitest';
import { PromptAnswerer } from '../src/main/mesh-prompt-answer';

const questions = [{ question: 'Which colour?' }];
const orderedAnswers = [{ answer: 'blue', picked: ['blue'] }];

async function answer(requestId: string) {
  const respond = vi.fn(async () => true);
  const a = new PromptAnswerer({ askEventOf: () => ({ payload: { tool_input: { questions } } }), respond } as never);
  await a.answer('s', 'd', { kind: 'question', requestId, reply: { kind: 'answers', answers: { 'Which colour?': 'blue' }, orderedAnswers } } as never);
  return (respond.mock.calls[0] as unknown[])?.[1] as { decision: { updatedInput: Record<string, unknown> } };
}

describe('a watching device answers a question', () => {
  it.each(['native-1', 'agy-1'])('the order travels for %s', async (id) => {
    expect((await answer(id)).decision.updatedInput.orderedAnswers).toEqual(orderedAnswers);
  });
});
