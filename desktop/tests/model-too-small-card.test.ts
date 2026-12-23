// A first message that cannot fit a small model says so and offers a different model, never "Summarise".
import { describe, it, expect } from 'vitest';
import { makeSession, scriptModel } from './helpers/harness-fakes';
import { errorCardCopy } from '../src/renderer/components/error-card-copy';

async function firstSend(contextLength: number, systemPrompt: string, text: string) {
  const events: any[] = [];
  const session = makeSession({ contextLength, model: scriptModel([{ text: 'ok' }]), tools: [], systemPrompt, onEvent: (e) => events.push(e) });
  await session.send(text);
  return events.find((e) => e.type === 'session-error')?.data;
}

describe('a chat that cannot start', () => {
  it('a model too small for the app’s own instructions is called too small', async () => {
    const error = await firstSend(8192, 'z'.repeat(60_000), 'hello');
    expect(error.errorCode).toBe('model-too-small');
    const card = errorCardCopy(error.errorKind, error.errorCode, error.text, 'openai-compatible')!;
    expect(card.actions).toEqual(['switch-model']);
    expect(card.line).toMatch(/too small/);
  });
  it('an enormous first message is called too long, with no summary offered', async () => {
    const error = await firstSend(32_768, 'sys', 'word '.repeat(40_000));
    expect(error.errorCode).toBe('message-too-long');
    expect(errorCardCopy(error.errorKind, error.errorCode, error.text, 'openai-compatible')!.actions).toEqual(['switch-model']);
  });
});
