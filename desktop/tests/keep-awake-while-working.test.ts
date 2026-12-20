// The iPhone screen stays on while a reply is being written, and every way a reply can end lets it go.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SessionRecords } from '../src/main/session-record';
import { startKeepAwakeWhileWorking, KEEP_AWAKE_CAP_MS } from '../src/main/keep-awake-while-working';

function rig() {
  let t = 1_000_000;
  const records = new SessionRecords({ now: () => t });
  // Same counting rule as the real powerSaveBlocker: screen is "on" while any hold is open.
  const open = new Set<number>(); let n = 0;
  const blocker = { start: () => { open.add(++n); return n; }, stop: (id: number) => { open.delete(id); } };
  const handle = startKeepAwakeWhileWorking({ records, blocker, now: () => t });
  const say = (id: string, type: string, data: Record<string, unknown> = {}) =>
    records.note(id, 'transcript:event', { type, uuid: `${type}-${++n}-${t}`, data });
  return { records, handle, open, say, advance: (ms: number) => { t += ms; vi.advanceTimersByTime(ms); }, awake: () => open.size > 0 };
}

afterEach(() => vi.useRealTimers());

describe('keep the iPhone screen on while the assistant writes', () => {
  it('holds when a turn starts and lets go when it completes', () => {
    vi.useFakeTimers(); const r = rig(); r.records.begin('a');
    expect(r.awake()).toBe(false);
    r.say('a', 'user-message', { text: 'hi' });
    expect(r.awake()).toBe(true);
    r.say('a', 'turn-complete');
    expect(r.awake()).toBe(false);
  });

  it.each([['session-error'], ['user-interrupt']])('lets go on %s', (type) => {
    vi.useFakeTimers(); const r = rig(); r.records.begin('a');
    r.say('a', 'user-message', { text: 'hi' });
    expect(r.awake()).toBe(true);
    r.say('a', type);
    expect(r.awake()).toBe(false);
  });

  it('lets go when the chat is closed mid-reply', () => {
    vi.useFakeTimers(); const r = rig(); r.records.begin('a');
    r.say('a', 'user-message', { text: 'hi' });
    r.records.drop('a');
    expect(r.awake()).toBe(false);
  });

  it('with two chats replying, stays on until both are done', () => {
    vi.useFakeTimers(); const r = rig(); r.records.begin('a'); r.records.begin('b');
    r.say('a', 'user-message', { text: 'hi' }); r.say('b', 'user-message', { text: 'yo' });
    r.say('a', 'turn-complete');
    expect(r.awake()).toBe(true);
    r.say('b', 'turn-complete');
    expect(r.awake()).toBe(false);
  });

  it('lets go after 30 minutes with no reply progress, and takes hold again on new progress', () => {
    vi.useFakeTimers(); const r = rig(); r.records.begin('a');
    r.say('a', 'user-message', { text: 'hi' });
    r.advance(KEEP_AWAKE_CAP_MS - 120_000);
    expect(r.awake()).toBe(true);
    r.say('a', 'assistant-text', { text: 'still going' }); // progress restarts the clock
    r.advance(KEEP_AWAKE_CAP_MS - 120_000);
    expect(r.awake()).toBe(true);
    r.advance(KEEP_AWAKE_CAP_MS);
    expect(r.awake()).toBe(false);
  });

  it('stop() releases every hold (backend shutdown)', () => {
    vi.useFakeTimers(); const r = rig(); r.records.begin('a'); r.records.begin('b');
    r.say('a', 'user-message', { text: 'hi' }); r.say('b', 'user-message', { text: 'yo' });
    r.handle.stop();
    expect(r.awake()).toBe(false);
  });
});

describe('wiring', () => {
  it('is started only on the iPhone, and stopped at shutdown', () => {
    const boot = fs.readFileSync(path.join(__dirname, '../src/main/headless/headless-boot.ts'), 'utf8');
    expect(boot).toMatch(/if \(hostOs\(\) === 'ios'\) keepAwakeStop = startKeepAwakeWhileWorking\(/);
    expect(boot).toMatch(/stop: async \(\) => \{\s*keepAwakeStop\?\.\(\)/);
  });
});
