// Which model an inactive chat is continued on (state/past-chat-reader.ts, pastResumeModel).
// Destin, 2026-12-11: "i dont like that it asks me for a model when i try to send a message/resume a session. the
// model should already be selected, as i can see the right model in the chip" and "i should be able to change which
// model i resume with before actually sending a message".
import { describe, it, expect } from 'vitest';
import { pastResumeModel } from '../src/renderer/state/past-chat-reader';

const here = { providerId: 'p1', modelId: 'gpt-5' };

describe('the model an inactive chat continues on', () => {
  it('a built-in chat continues on its own last model without asking, when that model is set up here', () => {
    expect(pastResumeModel('native', null, here)).toEqual({ binding: here, ask: false });
  });
  it('asks only when a built-in chat\'s model is not set up on this device and none was picked', () => {
    expect(pastResumeModel('native', null, null)).toEqual({ binding: undefined, ask: true });
  });
  it('the model picked on the chip wins', () => {
    expect(pastResumeModel('native', { runtime: 'native', providerId: 'p2', modelId: 'grok-4' }, here)).toEqual({ binding: { providerId: 'p2', modelId: 'grok-4' }, ask: false });
    expect(pastResumeModel('claude', { runtime: 'claude', alias: 'opus[1m]' }, null)).toEqual({ resumeModel: 'opus[1m]', ask: false });
  });
  it('a Claude Code chat with no pick reopens on its own model and never asks', () => {
    expect(pastResumeModel('claude', null, null)).toEqual({ resumeModel: undefined, ask: false });
  });
  it('a pick for the other engine is ignored: a chat cannot change engines', () => {
    expect(pastResumeModel('native', { runtime: 'claude', alias: 'sonnet' }, null).ask).toBe(true);
    expect(pastResumeModel('claude', { runtime: 'native', providerId: 'p2', modelId: 'grok-4' }, null)).toEqual({ resumeModel: undefined, ask: false });
  });
});
