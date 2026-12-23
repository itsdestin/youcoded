// The AI library re-checked the whole history before every request; harness/ai-sdk.ts checks each message
// object once. This fails if a library upgrade stops going through that shortcut.
import { describe, it, expect } from 'vitest';
import { ai } from '../src/main/harness/ai-sdk';
import { scriptedModel, stream, textChunks, finishChunk } from './helpers/scripted-model';

async function errorsFrom(messages: any[]): Promise<string[]> {
  const model = scriptedModel([stream(...textChunks('t', 'ok'), finishChunk('stop'))]);
  const errors: string[] = [];
  const result = ai().streamText({ model: model as any, messages, maxRetries: 0, onError: () => {} });
  try {
    for await (const part of result.fullStream) if (part.type === 'error') errors.push((part.error as Error).name);
  } catch (err) { errors.push((err as Error).name); }
  return errors;
}

describe('message checking before a model request', () => {
  it('does not re-check a message that already passed, and still checks new ones', async () => {
    const message: any = { role: 'user', content: 'hello' };
    expect(await errorsFrom([message])).toEqual([]);
    // Something only the schema check would reject, so it shows whether the check ran.
    message.providerOptions = 'not an object';
    expect(await errorsFrom([message])).toEqual([]);
    expect(await errorsFrom([{ ...message }])).toEqual(['AI_InvalidPromptError']);
  });

  it('never remembers a message that failed', async () => {
    const bad: any = { role: 'user', content: 123 };
    expect(await errorsFrom([bad])).toEqual(['AI_InvalidPromptError']);
    expect(await errorsFrom([bad])).toEqual(['AI_InvalidPromptError']);
  });
});
