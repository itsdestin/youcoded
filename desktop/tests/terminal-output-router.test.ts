// Pins terminal-output-router: output buffers until a terminal mounts then replays, acks release PTY credit, repaint requests are rate limited, ended sessions stay dead.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createTerminalOutputRouter } from '../src/main/terminal-output-router';

function setup(opts: { targets?: Record<string, number[]>; owner?: Record<string, number> } = {}) {
  const sm: any = new EventEmitter();
  sm.ackOutput = vi.fn(); sm.bounceSize = vi.fn();
  const targets: Record<string, number[]> = opts.targets ?? { s1: [1] };
  const owner: Record<string, number> = opts.owner ?? {};
  const wcs = new Map<number, any>();
  const wc = (id: number) => {
    const e: any = new EventEmitter(); e.isDestroyed = vi.fn(() => false); wcs.set(id, e); return e;
  };
  const sent: Array<[string, string, any[]]> = [];
  const winReg: any = new EventEmitter(); winReg.getOwner = (sid: string) => owner[sid];
  const r = createTerminalOutputRouter({
    sessionManager: sm, windowRegistry: winReg,
    routeTargets: (sid) => targets[sid] ?? [],
    sendForSession: (sid, ch, args) => sent.push([sid, ch, args]),
    fromId: (id) => wcs.get(id),
  });
  return { sm, r, sent, targets, owner, wc, wcs, winReg };
}

describe('terminal-output-router', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it('buffers output before ready and replays it in order on ready', () => {
    const { sm, r, sent, wc } = setup(); wc(1);
    sm.emit('pty-output', 's1', 'a'); sm.emit('pty-output', 's1', 'b');
    expect(sent).toEqual([]);
    r.ready('s1', 1);
    expect(sent).toEqual([['s1', 'pty:output:s1', ['a']], ['s1', 'pty:output:s1', ['b']]]);
    sm.emit('pty-output', 's1', 'c');
    expect(sent.at(-1)).toEqual(['s1', 'pty:output:s1', ['c']]);
    expect(sent).toHaveLength(3);
  });

  it('releases credit at once for output nobody can confirm (pre-mount), and replay is owed until acked', () => {
    const { sm, r, wc } = setup(); wc(1);
    sm.emit('pty-output', 's1', 'abcd');
    expect(sm.ackOutput).toHaveBeenCalledWith('s1', 4);
    // 4 buffered chars are replayed to the terminal, so it owes those plus the next 3.
    sm.ackOutput.mockClear();
    r.ready('s1', 1);
    sm.emit('pty-output', 's1', 'xyz');
    expect(sm.ackOutput).not.toHaveBeenCalled();
    r.ack('s1', 1, 3);
    expect(sm.ackOutput).not.toHaveBeenCalled();
    r.ack('s1', 1, 4);
    expect(sm.ackOutput).toHaveBeenCalledWith('s1', 3);
  });

  it('ignores malformed ready/ack input', () => {
    const { sm, r, sent, wc } = setup(); wc(1);
    sm.emit('pty-output', 's1', 'a');
    r.ready('s1', undefined);
    r.ready(5 as any, 1);
    expect(sent).toEqual([]);
    r.ready('s1', 1);
    sm.ackOutput.mockClear();
    sm.emit('pty-output', 's1', 'abc');
    for (const bad of ['3', NaN, Infinity, 0, -5, null]) r.ack('s1', 1, bad);
    r.ack('s1', undefined, 3);
    expect(sm.ackOutput).not.toHaveBeenCalled();
  });

  it('remembers a ready from a not-yet-routed window and promotes it once routing includes it', () => {
    const { sm, r, sent, targets, winReg, wc } = setup({ targets: { s1: [] } }); wc(1);
    sm.emit('pty-output', 's1', 'hello');
    r.ready('s1', 1);
    expect(sent).toEqual([]);
    targets.s1 = [1];
    winReg.emit('changed');
    expect(sent).toEqual([['s1', 'pty:output:s1', ['hello']]]);
  });

  it('forgets a pending ready if its page navigates away before routing includes it', () => {
    const { sm, r, sent, targets, winReg, wc } = setup({ targets: { s1: [] } }); const w = wc(1);
    sm.emit('pty-output', 's1', 'hello');
    r.ready('s1', 1);
    w.emit('destroyed');
    targets.s1 = [1];
    winReg.emit('changed');
    expect(sent).toEqual([]);
  });

  it('a non-primary window mounting does not open the buffer, and first mount does not repaint', () => {
    const { sm, r, sent, wc } = setup({ targets: { s1: [1, 2] }, owner: { s1: 1 } }); wc(1); wc(2);
    sm.emit('pty-output', 's1', 'a');
    r.ready('s1', 2);
    expect(sent).toEqual([]);
    expect(sm.bounceSize).not.toHaveBeenCalled();
    r.ready('s1', 1);
    expect(sent).toHaveLength(1);
    expect(sm.bounceSize).not.toHaveBeenCalled();
  });

  it('a re-mount after output was drawn asks for one repaint', () => {
    const { sm, r, wc } = setup(); wc(1);
    r.ready('s1', 1);
    sm.emit('pty-output', 's1', 'x');
    r.ready('s1', 1);
    expect(sm.bounceSize).toHaveBeenCalledTimes(1);
  });

  it('repaint is accepted only from routed windows and rate limited to one per second with one trailing request', () => {
    const { r, sm, wc } = setup(); wc(1);
    r.repaint('s1', 99); r.repaint('s1', undefined);
    expect(sm.bounceSize).not.toHaveBeenCalled();
    r.repaint('s1', 1);
    expect(sm.bounceSize).toHaveBeenCalledTimes(1);
    r.repaint('s1', 1); r.repaint('s1', 1); r.repaint('s1', 1);
    expect(sm.bounceSize).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(sm.bounceSize).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000);
    expect(sm.bounceSize).toHaveBeenCalledTimes(2);
  });

  it('end cancels a trailing repaint and ignores later ready for that session', () => {
    const { r, sm, sent, wc } = setup(); wc(1);
    r.repaint('s1', 1); r.repaint('s1', 1);
    r.end('s1');
    vi.advanceTimersByTime(2000);
    expect(sm.bounceSize).toHaveBeenCalledTimes(1);
    r.ready('s1', 1);
    sm.emit('pty-output', 's1', 'late');
    expect(sent).toEqual([]);
  });

  it('trims oversized pre-mount output to the newest text and repaints on mount', () => {
    const { sm, r, sent, wc } = setup(); wc(1);
    const line = 'x'.repeat(99) + '\n';
    const chunk = line.repeat(10_000); // ~1 MB
    for (let i = 0; i < 5; i++) sm.emit('pty-output', 's1', chunk);
    sm.emit('pty-output', 's1', '\x1b[Hnewest\n');
    r.ready('s1', 1);
    const total = sent.reduce((n, s) => n + s[2][0].length, 0);
    expect(total).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(sent.at(-1)![2][0]).toContain('newest');
  });

  it('remembers at most 512 ended sessions (oldest forgotten)', () => {
    const { r, sm, sent, wc } = setup({ targets: { s0: [1], s599: [1] } }); wc(1);
    for (let i = 0; i < 600; i++) r.end('s' + i);
    r.ready('s599', 1);  // newest still ended: ignored
    sm.emit('pty-output', 's599', 'x');
    expect(sent).toEqual([]);
    r.ready('s0', 1);    // oldest evicted from memory: accepted again
    sm.emit('pty-output', 's0', 'y');
    expect(sent).toEqual([['s0', 'pty:output:s0', ['y']]]);
  });
});
