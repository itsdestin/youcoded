// @vitest-environment jsdom
//
// A window that is not being painted can stop running animation frames while it still says "visible". The chat must keep
// drawing what Claude says anyway: the queued lines have to reach the screen without a frame (Mesh test rig: a moved chat's
// view froze, a delivered message showed "Not sure this was sent").
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installTranscriptBatcher } from '../src/renderer/state/transcript-batch';
import type { ChatAction } from '../src/renderer/state/chat-types';

const realRaf = window.requestAnimationFrame;
const realCaf = window.cancelAnimationFrame;
let frames = new Map<number, FrameRequestCallback>();
let nextId = 1;
beforeEach(() => {
  vi.useFakeTimers();
  frames = new Map(); nextId = 1;
  // A display that never delivers a frame: callbacks are kept, never run.
  window.requestAnimationFrame = (cb) => { const id = nextId++; frames.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { frames.delete(id); };
});
afterEach(() => { vi.useRealTimers(); window.requestAnimationFrame = realRaf; window.cancelAnimationFrame = realCaf; });

const line = (n: number): ChatAction => ({ type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: 's1', uuid: `u${n}`, text: `w${n}`, timestamp: n } as ChatAction);

describe('transcript batcher when animation frames never run', () => {
  it('still applies queued lines, in order, shortly after they arrive', () => {
    const got: ChatAction[] = [];
    const b = installTranscriptBatcher((batch) => { got.push(...batch); });
    b.push(line(1)); b.push(line(2));
    expect(got).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(got.map((a: any) => a.timestamp)).toEqual([1, 2]);
    b.dispose();
  });

  it('keeps applying lines that arrive after an earlier batch (it does not stand down after the first stall)', () => {
    const got: ChatAction[] = [];
    const b = installTranscriptBatcher((batch) => { got.push(...batch); });
    b.push(line(1));
    vi.advanceTimersByTime(500);
    b.push(line(2));
    vi.advanceTimersByTime(500);
    expect(got.map((a: any) => a.timestamp)).toEqual([1, 2]);
    b.dispose();
  });

  it('does not apply twice when a frame does run first', () => {
    const got: ChatAction[] = [];
    const b = installTranscriptBatcher((batch) => { got.push(...batch); });
    b.push(line(1));
    for (const cb of [...frames.values()]) { frames.clear(); cb(16); }
    vi.advanceTimersByTime(500);
    expect(got).toHaveLength(1);
    b.dispose();
  });
});
