// Which model an inactive chat is continued on (pastResumeModel): it is already selected from what the
// chip shows, and can be changed before sending.
import { describe, it, expect } from 'vitest';
import { pastPickFits, pastResumeModel } from '../src/renderer/state/past-chat-reader';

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

// A family picked on an unopened Antigravity chat's chip rides to the resume as an 'antigravity'
// binding, never the Claude-alias slot (the Resume list fills that with a Claude model).
describe('an inactive Antigravity chat', () => {
  it('continues on the family picked on the chip', () => {
    expect(pastResumeModel('antigravity', { runtime: 'antigravity', modelId: 'gemini-3-pro' }, null))
      .toEqual({ binding: { providerId: 'antigravity', modelId: 'gemini-3-pro' }, ask: false });
  });
  it('with no pick, or agy\'s own "default" row (no id), reopens on its saved family and never asks', () => {
    expect(pastResumeModel('antigravity', null, null)).toEqual({ ask: false });
    expect(pastResumeModel('antigravity', { runtime: 'antigravity' }, null)).toEqual({ ask: false });
  });
  it('ignores a pick for another engine and never takes a Claude alias', () => {
    const r = pastResumeModel('antigravity', { runtime: 'claude', alias: 'opus' }, null);
    expect(r).toEqual({ ask: false });
    expect(r.resumeModel).toBeUndefined();
    expect(pastResumeModel('antigravity', { runtime: 'native', providerId: 'p2', modelId: 'grok-4' }, here)).toEqual({ ask: false });
  });
});

describe('the Effort level picked on an inactive Antigravity chat', () => {
  it('rides alone (keeping the saved family) or with a picked family', () => {
    expect(pastResumeModel('antigravity', null, null, 'low')).toEqual({ binding: { providerId: 'antigravity', modelId: '', effort: 'low' }, ask: false });
    expect(pastResumeModel('antigravity', { runtime: 'antigravity', modelId: 'gemini-3-pro' }, null, 'xhigh'))
      .toEqual({ binding: { providerId: 'antigravity', modelId: 'gemini-3-pro', effort: 'xhigh' }, ask: false });
  });
  it('never reaches a Claude Code or built-in chat', () => {
    expect(pastResumeModel('claude', null, null, 'low')).toEqual({ resumeModel: undefined, ask: false });
    expect(pastResumeModel('native', null, here, 'low')).toEqual({ binding: here, ask: false });
  });
});

describe('which chip picks an inactive chat keeps (three engines)', () => {
  const claude = { runtime: 'claude', alias: 'sonnet' } as const;
  const native = { runtime: 'native', providerId: 'p1', modelId: 'gpt-5' } as const;
  const agy = { runtime: 'antigravity', modelId: 'gemini-3-pro' } as const;
  it.each([
    ['claude', claude, true], ['claude', native, false], ['claude', agy, false],
    [undefined, claude, true], [undefined, agy, false],
    ['native', native, true], ['native', claude, false], ['native', agy, false],
    ['antigravity', agy, true], ['antigravity', claude, false], ['antigravity', native, false],
  ] as const)('a %s chat, pick %o: %s', (provider, pick, fits) => {
    expect(pastPickFits(provider, pick)).toBe(fits);
  });
});
