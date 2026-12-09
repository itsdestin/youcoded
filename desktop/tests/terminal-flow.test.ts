// Pins TerminalFlow's credit bookkeeping (when the PTY worker is released from its brake) and watchWebContents' fire-once rules, so a brake can never outlive its terminal.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { TerminalFlow, watchWebContents } from '../src/main/terminal-flow';

function setup() {
  const st = { targets: [1] as number[], owner: 1 as number | null, dead: new Set<number>(), t: 0 };
  const released: number[] = [];
  const gone = new Map<number, () => void>();
  const lost: string[][] = [];
  const flow = new TerminalFlow({
    targets: () => st.targets,
    isOwner: (_s, w) => st.owner === w,
    alive: (w) => !st.dead.has(w),
    release: (_s, n) => { released.push(n); },
    now: () => st.t,
    watch: (w, g) => { gone.set(w, g); },
    lost: (s) => { lost.push(s); },
  });
  const sum = () => released.reduce((a, b) => a + b, 0);
  return { st, released, gone, lost, flow, sum };
}

describe('TerminalFlow', () => {
  it('releases output immediately when no consumer exists', () => {
    const { flow, sum } = setup();
    flow.output('s', 100, true);
    expect(sum()).toBe(100);
  });

  it('holds credit while the consumer owes, releases on ack', () => {
    const { flow, sum } = setup();
    flow.ready('s', 1, 0);
    flow.output('s', 100, true);
    expect(sum()).toBe(0);
    flow.ack('s', 1, 60);
    expect(sum()).toBe(60);
    flow.ack('s', 1, 1000); // over-ack clamps, never releases more than was produced
    expect(sum()).toBe(100);
  });

  it('unrouted output is released at once even with a consumer', () => {
    const { flow, sum } = setup();
    flow.ready('s', 1, 0);
    flow.output('s', 50, false);
    expect(sum()).toBe(50);
  });

  it('ack from unknown window or session is ignored', () => {
    const { flow, sum } = setup();
    flow.ack('nope', 1, 10);
    flow.ready('s', 1, 0);
    flow.output('s', 10, true);
    flow.ack('s', 99, 10);
    expect(sum()).toBe(0);
  });

  it('waits for the slowest live consumer', () => {
    const { flow, st, sum } = setup();
    st.targets = [1, 2]; st.owner = 1;
    flow.ready('s', 1, 0); flow.ready('s', 2, 0);
    flow.output('s', 100, true);
    flow.ack('s', 1, 100);
    expect(sum()).toBe(0);
    flow.ack('s', 2, 70);
    expect(sum()).toBe(70);
  });

  it('drops a quiet non-owner that owes, so the owner is not held hostage', () => {
    const { flow, st, sum } = setup();
    st.targets = [1, 2]; st.owner = 1;
    flow.ready('s', 1, 0); flow.ready('s', 2, 0);
    flow.output('s', 100, true);
    flow.ack('s', 1, 100);
    st.t = 6000;
    flow.recompute();
    expect(sum()).toBe(100);
  });

  it('never drops a sole non-owner consumer for being quiet', () => {
    const { flow, st, sum } = setup();
    st.owner = null;
    flow.ready('s', 1, 0);
    flow.output('s', 100, true);
    st.t = 60000;
    flow.recompute();
    expect(sum()).toBe(0);
  });

  it('a consumer no longer targeted owes nothing and is released', () => {
    const { flow, st, sum } = setup();
    flow.ready('s', 1, 0);
    flow.output('s', 100, true);
    st.targets = [];
    flow.recompute();
    expect(sum()).toBe(100);
    expect(flow.hasConsumer('s')).toBe(false);
    st.targets = [1]; // routed again: stale count must not return
    flow.output('s', 5, true);
    expect(sum()).toBe(100);
    flow.ack('s', 1, 5);
    expect(sum()).toBe(105);
  });

  it('a dead window stops counting', () => {
    const { flow, st, sum } = setup();
    flow.ready('s', 1, 0);
    flow.output('s', 10, true);
    st.dead.add(1);
    flow.recompute();
    expect(sum()).toBe(10);
    expect(flow.hasConsumer('s')).toBe(false);
  });

  it('ready with a backlog makes the new consumer owe it; remount resets only that window', () => {
    const { flow, st, sum } = setup();
    st.targets = [1, 2];
    flow.ready('s', 1, 0);
    flow.output('s', 40, true);
    flow.ready('s', 2, 30); // window 1 also owes the 30 backlog -> 70
    flow.ack('s', 1, 70);
    expect(sum()).toBe(10); // worker owes 40 (backlog is not worker credit); window 2 still owes 30
    flow.ready('s', 2, 0); // remount forgets in-flight for window 2
    expect(sum()).toBe(40);
  });

  it('windowGone releases and reports the sessions; the watch callback notifies lost()', () => {
    const { flow, gone, lost, sum } = setup();
    flow.ready('a', 1, 0); flow.ready('b', 1, 0);
    flow.output('a', 10, true);
    expect(sum()).toBe(0);
    gone.get(1)!();
    expect(sum()).toBe(10);
    expect(lost).toEqual([['a', 'b']]);
    expect(flow.windowGone(1)).toEqual([]);
  });

  it('watches each window only once', () => {
    const { flow, gone } = setup();
    flow.ready('a', 1, 0);
    const first = gone.get(1);
    flow.ready('b', 1, 0);
    expect(gone.get(1)).toBe(first);
  });

  it('end() forgets the session', () => {
    const { flow } = setup();
    flow.ready('s', 1, 0);
    expect(flow.tracked()).toBe(1);
    flow.end('s');
    expect(flow.tracked()).toBe(0);
    expect(flow.hasConsumer('s')).toBe(false);
  });
});

describe('watchWebContents', () => {
  it('fires once on destroyed and detaches the other listeners', () => {
    const wc = new EventEmitter(); const gone = vi.fn();
    watchWebContents(wc as any, gone);
    wc.emit('destroyed'); wc.emit('render-process-gone');
    expect(gone).toHaveBeenCalledTimes(1);
    expect(wc.listenerCount('did-start-navigation')).toBe(0);
    expect(wc.listenerCount('render-process-gone')).toBe(0);
  });

  it('fires on a main-frame cross-document navigation (event-object form)', () => {
    const wc = new EventEmitter(); const gone = vi.fn();
    watchWebContents(wc as any, gone);
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('ignores subframe and in-page navigations', () => {
    const wc = new EventEmitter(); const gone = vi.fn();
    watchWebContents(wc as any, gone);
    wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(gone).not.toHaveBeenCalled();
  });

  it('supports the legacy positional-argument form', () => {
    const wc = new EventEmitter(); const gone = vi.fn();
    watchWebContents(wc as any, gone);
    wc.emit('did-start-navigation', {}, 'u', true, true);
    expect(gone).not.toHaveBeenCalled();
    wc.emit('did-start-navigation', {}, 'u', false, true);
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
