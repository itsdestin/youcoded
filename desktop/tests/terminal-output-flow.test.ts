// What happens to a program's output between the shell and the screen, in pty-worker.js: it is batched, braked when the
// terminal cannot keep up (a `cat` of a huge file), nudged to repaint, and flushed on exit. The first half drives the
// real worker file against a fake PTY with fake timers (exact, fast); the second forks the real worker over a REAL
// node-pty and a real producer (Linux/macOS), to prove the kernel really blocks the program and the final bytes survive.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { loadWorker } from './helpers/pty-worker-harness';

type Worker = ReturnType<typeof loadWorker>;
const SMALL = { YOUCODED_PTY_FLOW_HIGH: '1000', YOUCODED_PTY_FLOW_LOW: '300', YOUCODED_PTY_FLOW_STALL_MS: '5000' };
const sent = (w: Worker) => w.fakeProcess.send.mock.calls.map((c: any[]) => c[0]);
const dataSent = (w: Worker) => sent(w).filter((m: any) => m?.type === 'data').map((m: any) => m.data as string);
const sizesSent = (w: Worker) => sent(w).filter((m: any) => m?.type === 'size').map((m: any) => `${m.cols}x${m.rows}`);
/** Output the program makes, then enough time for the 4 ms batch to go out. */
const flush = (w: Worker, text: string) => { w.emitData(text); vi.advanceTimersByTime(10); };

describe('output batching', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('the first chunk after a quiet moment goes at once, followers merge in order on the timer, and a full batch does not wait', () => {
    const w = loadWorker();
    w.emitData('echo');                                       // a keystroke echo pays nothing
    expect(dataSent(w)).toEqual(['echo']);
    vi.advanceTimersByTime(10);
    w.emitData('a'); w.emitData('b'); w.emitData('c');
    expect(dataSent(w)).toEqual(['echo', 'a']);
    vi.advanceTimersByTime(4);
    expect(dataSent(w)).toEqual(['echo', 'a', 'bc']);
    vi.advanceTimersByTime(10);
    w.emitData('x');
    w.emitData('y'.repeat(150 * 1024));
    expect(dataSent(w)).toHaveLength(4);
    w.emitData('z'.repeat(150 * 1024));                       // the batch reached its size cap: flushed, no timer needed
    expect(dataSent(w)).toHaveLength(5);
    expect(dataSent(w)[4]).toHaveLength(300 * 1024);
  });

  it('never splits or drops a character: what was sent is exactly what was read', () => {
    const w = loadWorker();
    const parts = ['😀', 'é', '\x1b[31m', 'red', '\x1b[0m', '字'.repeat(1000), 'tail'];
    for (const p of parts) { w.emitData(p); vi.advanceTimersByTime(1); }
    vi.advanceTimersByTime(10);
    expect(dataSent(w).join('')).toBe(parts.join(''));
  });
});

// WHY 'linux' on every worker here: the nudge is never made on Windows, and these defaulted to the machine's own platform.
describe('repaint nudge (after output was cut from a backlog)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shrinks the PTY one column and restores it, reporting each size to main in stream order; overlapping requests narrow once', () => {
    const w = loadWorker(undefined, {}, 'linux');
    flush(w, 'x');
    w.emitData('old-size-text');                              // held in the batch when the request lands
    w.deliver({ type: 'bounce' });
    expect(w.fakePty.resize).toHaveBeenLastCalledWith(79, 24);
    vi.advanceTimersByTime(50);
    w.deliver({ type: 'bounce' });                            // a second request inside the window: ignored
    vi.advanceTimersByTime(200);
    expect(w.fakePty.resize.mock.calls).toEqual([[79, 24], [80, 24]]);
    // WHY order: main's headless copy of the terminal lays text out at the size it is told, so output made at the old
    // size must go ahead of the size message (the send gate reads that copy).
    const seq = sent(w).filter((m: any) => m?.type === 'data' || m?.type === 'size').map((m: any) => (m.type === 'size' ? `size ${m.cols}x${m.rows}` : `data ${m.data}`));
    expect(seq).toEqual(['data x', 'data old-size-text', 'size 79x24', 'size 80x24']);
    w.deliver({ type: 'bounce' });                            // and a later one works again
    vi.advanceTimersByTime(200);
    expect(w.fakePty.resize).toHaveBeenCalledTimes(4);
    expect(w.fakePty.cols).toBe(80);
  });

  // A real resize (a phone's session:resize, a window) landing between the two halves is the user's size: the stale
  // restore must never override it — even a resize to the nudged width itself (flagged, not guessed from the size).
  it.each([[100, 30], [50, 20], [79, 24]])('a real resize to %ix%i between the two halves stands, and is reported', (cols, rows) => {
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.deliver({ type: 'resize', cols, rows });
    vi.advanceTimersByTime(200);
    expect([w.fakePty.cols, w.fakePty.rows]).toEqual([cols, rows]);
    expect(w.fakePty.resize).not.toHaveBeenCalledWith(80, 24);
    expect(sizesSent(w)).toEqual(['79x24', `${cols}x${rows}`]);
  });

  it('a PTY that fails mid-nudge never crashes the worker or leaves the nudge stuck', () => {
    const exited = loadWorker(undefined, {}, 'linux');
    exited.deliver({ type: 'bounce' });
    exited.fakePty.resize.mockImplementation(() => { throw new Error('ioctl(2) failed, EBADF'); });   // the fd closed
    exited.exitPty();
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
    expect(exited.fakePty.resize).toHaveBeenCalledTimes(1);   // only the narrowing; the restore never ran

    const first = loadWorker(undefined, {}, 'linux');
    first.fakePty.resize.mockImplementationOnce(() => { throw new Error('EBADF'); });
    expect(() => first.deliver({ type: 'bounce' })).not.toThrow();
    first.deliver({ type: 'bounce' });                        // not blocked by a stale in-progress flag
    vi.advanceTimersByTime(200);
    expect(first.fakePty.cols).toBe(80);

    const restore = loadWorker(undefined, {}, 'linux');
    restore.deliver({ type: 'bounce' });
    restore.fakePty.resize.mockImplementation(() => { throw new Error('EBADF'); });
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
  });

  it('is never made during a hand-off stop, after the PTY exited, or on Windows (ConPTY re-emits its buffer on every resize)', () => {
    const h = loadWorker(undefined, {}, 'linux');
    h.deliver({ type: 'stop-for-handoff' }); h.deliver({ type: 'bounce' });
    const e = loadWorker(undefined, {}, 'linux');
    e.exitPty(); e.deliver({ type: 'bounce' });
    e.fakePty.resize.mockImplementation(() => { throw new Error('EBADF'); });
    expect(() => e.deliver({ type: 'resize', cols: 90, rows: 30 })).not.toThrow();   // a plain resize after exit is harmless
    const win = loadWorker(undefined, {}, 'win32');
    win.deliver({ type: 'bounce' });
    vi.advanceTimersByTime(130);
    for (const w of [h, e, win]) expect(w.fakePty.resize).not.toHaveBeenCalled();
  });
});

describe('flow control', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const braked = (extra: Record<string, string> = {}) => { const w = loadWorker(undefined, { ...SMALL, ...extra }); flush(w, 'a'.repeat(1200)); return w; };

  it('pauses the PTY above the high mark and resumes only below the low mark; never pauses twice or counts below zero', () => {
    const w = loadWorker(undefined, SMALL);
    flush(w, 'a'.repeat(600));
    expect(w.fakePty.pause).not.toHaveBeenCalled();
    flush(w, 'b'.repeat(600));                                // 1200 owed >= 1000
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    w.deliver({ type: 'ack', n: 700 });                       // 500 owed: still above LOW
    expect(w.fakePty.resume).not.toHaveBeenCalled();
    w.deliver({ type: 'ack', n: 300 });                       // 200 owed: below LOW
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);

    const o = braked();
    flush(o, 'b'.repeat(500));                                // a read already in flight after the pause
    expect(o.fakePty.pause).toHaveBeenCalledTimes(1);
    o.deliver({ type: 'ack', n: 99999 });
    expect(o.fakePty.resume).toHaveBeenCalledTimes(1);
    flush(o, 'c'.repeat(900));                                // owed starts from 0, not from a negative
    expect(o.fakePty.pause).toHaveBeenCalledTimes(1);
  });

  it('a lost acknowledgement cannot freeze the session (after the stall time it lets more through and re-arms), but a slow live terminal is not stalled', () => {
    const w = braked();
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4900);
    expect(w.fakePty.resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
    flush(w, 'b'.repeat(1200));                               // and the brake comes back on
    expect(w.fakePty.pause).toHaveBeenCalledTimes(2);

    const slow = loadWorker(undefined, SMALL);
    flush(slow, 'a'.repeat(2000));
    for (let i = 0; i < 4; i++) { vi.advanceTimersByTime(4000); slow.deliver({ type: 'ack', n: 10 }); }
    expect(slow.fakePty.resume).not.toHaveBeenCalled();
  });

  it('keystrokes and Ctrl+C reach the PTY while output is braked', async () => {
    const w = loadWorker(undefined, SMALL);
    flush(w, 'a'.repeat(5000));
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    w.deliver({ type: 'input', data: '\x03' });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.writes).toContain('\x03');
  });

  it('on exit the waiting batch goes out BEFORE the exit message, a paused PTY is let go, and it never brakes again', () => {
    const w = braked();
    w.emitData('LAST LINES');                                 // sits in the batch
    w.exitPty();
    const types = sent(w).map((m: any) => m.type + (m.data === 'LAST LINES' ? ':last' : ''));
    expect(types.indexOf('data:last')).toBeGreaterThan(-1);
    expect(types.indexOf('data:last')).toBeLessThan(types.indexOf('exit'));
    expect(w.fakePty.resume).toHaveBeenCalled();
    flush(w, 'b'.repeat(5000));
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
  });

  it('notices the child exiting while paused and lets the rest out (node-pty drops unread bytes 200 ms after exit)', () => {
    const w = braked();
    expect(w.fakePty.resume).not.toHaveBeenCalled();
    (w.fakePty as any)._boundClose = true;                    // node-pty's "child exited, draining" flag
    vi.advanceTimersByTime(50);
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
  });

  it('installs the exit drain before node-pty creates its exit flag, and holds socket destruction only once', () => {
    // WHY: UnixTerminal creates _boundClose ONLY in its exit callback, not at spawn; model that exact shape so the guard
    // cannot silently opt out before a loaded exit.
    const socket = Object.assign(new EventEmitter(), { destroyed: false, destroy: vi.fn() });
    const originalDestroy = socket.destroy;
    const w = loadWorker(undefined, SMALL, 'linux', {}, { _socket: socket });
    expect('_boundClose' in w.fakePty).toBe(false);
    expect(socket.destroy).not.toBe(originalDestroy);
    flush(w, 'a'.repeat(1200));
    (w.fakePty as any)._boundClose = true;
    socket.destroy();
    expect(originalDestroy).not.toHaveBeenCalled();
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(originalDestroy).toHaveBeenCalledTimes(1);
    socket.destroy();
    expect(originalDestroy).toHaveBeenCalledTimes(2);         // no second drain delay
    socket.emit('close');
  });

  it.each(['kill', 'stop-for-handoff'])('%s releases a paused PTY so the exit is not held open', (type) => {
    const w = braked();
    w.deliver({ type });
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
  });
});

// ── The real worker over a real PTY ──────────────────────────────────────────────────────────────
const WORKER = path.join(__dirname, '..', 'src', 'main', 'pty-worker.js');
const canRun = process.platform !== 'win32';

// A real blocking write(), like `cat` or a compiler: it stalls when the kernel's pty buffer is full. It stays open after
// its marker until sent a key. WHY (CI: the last 80 lines lost): the brake re-arms once released, and if it is on when
// the program exits the system may discard the unread remainder — the exit-while-braked limit the exit cases are sized
// for. The RAW-READY sentinel is written once echo is off, so a test sends its key on a signal, never on time (a key sent
// earlier was ECHOED into the output).
const PRODUCER = `
const fs = require('fs');
const lines = Number(process.argv[1]);
let buf = '', i = 0;
while (i < lines) {
  buf = '';
  for (let k = 0; k < 4000 && i < lines; k++, i++) buf += 'L' + i + ' ' + 'x'.repeat(40) + '\\n';
  const b = Buffer.from(buf); let off = 0;
  while (off < b.length) { try { off += fs.writeSync(1, b, off, b.length - off); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }
}
fs.writeSync(1, 'DONE-MARKER\\n');
process.stdin.setRawMode(true);
fs.writeSync(1, 'RAW-READY');
process.stdin.once('data', () => process.exit(0));
`;
// The same lines in small pieces a few ms apart, as a real program prints: the brake goes on, and the rest waits UNREAD
// in the kernel when it exits.
const PRODUCER_IN_PIECES = `
const fs = require('fs');
const lines = Number(process.argv[1]);
const nap = new Int32Array(new SharedArrayBuffer(4));
for (let i = 0; i < lines; i += 10) {
  let buf = '';
  for (let k = i; k < Math.min(lines, i + 10); k++) buf += 'L' + k + ' ' + 'x'.repeat(40) + '\\n';
  if (i + 10 >= lines) buf += 'DONE-MARKER\\n';
  const b = Buffer.from(buf); let off = 0;
  while (off < b.length) { try { off += fs.writeSync(1, b, off, b.length - off); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }
  Atomics.wait(nap, 0, 0, 10);   // longer than the worker's 4 ms batching, so each piece is its own read
}
`;
// 150 lines (~6.8 KB) with HIGH 6000: the brake goes on after the 14th piece so ONE piece is left unread at exit. WHY so
// small: Linux 6.17 kept only ~5 KB of an exited program's unread output, discarding the rest in the kernel; the app
// cannot recover that. macOS discards a program's FINAL write when nobody is reading as it exits, so the two
// exit-while-braked cases run only where the system keeps the remainder.
const EXIT_LINES = 150;
const EXIT_DROPS_FINAL_WRITE = process.platform === 'darwin';
const expected = (lines: number) => {
  let s = '';
  for (let i = 0; i < lines; i++) s += 'L' + i + ' ' + 'x'.repeat(40) + '\r\n';   // the tty turns \n into \r\n
  return s + 'DONE-MARKER\r\n';
};

function startReal(lines: number, env: Record<string, string>, producer = PRODUCER) {
  const child: ChildProcess = fork(WORKER, [], { env: { ...process.env, ...env }, silent: true, execArgv: [] });
  const state = { out: '', sent: 0, acked: 0, maxOwed: 0, exited: false, auto: true, error: null as Error | null };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false, closed = false;
  // WHY the code check: connected can still be true when the kernel pipe has just closed; that race is not a failure.
  const onSendError = (e: Error | null) => {
    if (!e) return;
    if (['EPIPE', 'ERR_IPC_CHANNEL_CLOSED'].includes((e as NodeJS.ErrnoException).code ?? '')) closed = true; else state.error = e;
  };
  const ack = (n: number) => {
    if (stopped || closed || state.exited || !child.connected) return;
    state.acked += n;
    try { child.send({ type: 'ack', n }, onSendError); } catch (e) { onSendError(e as Error); }
  };
  child.on('message', (m: any) => {
    if (stopped) return;
    if (m.type === 'data') {
      state.out += m.data; state.sent += m.data.length;
      state.maxOwed = Math.max(state.maxOwed, state.sent - state.acked);
      if (state.auto && !state.exited && !closed) { const t = setTimeout(() => { timers.delete(t); ack(m.data.length); }, 2); timers.add(t); }
    } else if (m.type === 'exit') { state.exited = true; for (const t of timers) clearTimeout(t); timers.clear(); }
  });
  child.on('disconnect', () => { closed = true; }); child.on('exit', () => { closed = true; });
  child.send({ type: 'spawn', command: process.execPath, args: ['-e', producer, String(lines)], cwd: process.cwd(), cols: 120, rows: 30 }, onSendError);
  // WHY performance.now: it measures active time; Date.now jumps with system suspend while the child's timers do not.
  const until = (pred: () => boolean, ms: number) => new Promise<boolean>((resolve, reject) => {
    const t0 = performance.now();
    const check = () => { if (state.error) return reject(state.error); if (pred()) return resolve(true); if (stopped || performance.now() - t0 > ms) return resolve(false); setTimeout(check, 50); };
    check();
  });
  const stop = () => { stopped = true; for (const t of timers) clearTimeout(t); timers.clear(); try { child.kill('SIGKILL'); } catch { /* gone */ } };
  return { child, state, until, ack, stop };
}
// What the program printed, as the terminal delivered it. WHY the macOS step: under a flood macOS's terminal driver now
// and then emits a line ending's return twice ("\r\r\n"); that is the kernel's doing, passed through untouched, and a lost
// or duplicated LINE still fails the comparison.
const received = (r: { state: { out: string } }) => (process.platform === 'darwin' ? r.state.out.replace(/\r+\n/g, '\r\n') : r.state.out).replace('RAW-READY', '');
/** Where two long outputs first part — a failure message, not a check. */
const firstDifference = (got: string, want: string) => {
  let i = 0;
  while (i < got.length && i < want.length && got[i] === want[i]) i++;
  return `first difference at ${i} of ${want.length}: expected …${JSON.stringify(want.slice(Math.max(0, i - 40), i + 20))}… got …${JSON.stringify(got.slice(Math.max(0, i - 40), i + 20))}…`;
};

describe.skipIf(!canRun)('flow control over a real PTY', () => {
  const kids: ReturnType<typeof startReal>[] = [];
  afterEach(() => {
    const finished = kids.splice(0);
    for (const r of finished) r.stop();
    for (const r of finished) expect(r.state.error).toBeNull();
  });

  it('with no acknowledgements the program is really blocked at the high mark; releasing it delivers a large flood byte for byte', async () => {
    const lines = 250_000;                                    // ~11 MB
    const r = startReal(lines, { YOUCODED_PTY_FLOW_HIGH: '200000', YOUCODED_PTY_FLOW_LOW: '50000', YOUCODED_PTY_FLOW_STALL_MS: '600000' });
    kids.push(r);
    r.state.auto = false;
    // WHY a signal first: "more than 100 000 sent" after a fixed guess can be outrun by a busy machine.
    expect(await r.until(() => r.state.sent > 100_000, 60000)).toBe(true);
    // settle (negative assertion): what is in flight when the brake went on lands, then the count holds below the bound.
    // WHY until it has been still for a second, not one fixed second (2026-12-16): the reads in flight landed after it
    // (352,840 then 553,321, both far below the bound) in a run the computer's sleep most likely cut through. A brake that does not hold never goes still, and passes the bound.
    let last = -1; let since = 0;
    expect(await r.until(() => {
      if (r.state.sent !== last) { last = r.state.sent; since = performance.now(); }
      return r.state.sent >= 200_000 + 700_000 || performance.now() - since >= 1000;
    }, 20000)).toBe(true);
    const frozenAt = r.state.sent;
    expect(frozenAt).toBeLessThan(200_000 + 700_000);         // nowhere near the ~11 MB the program wants to print
    // settle: a NEGATIVE check — output that resumed would show up in this second.
    await new Promise((res) => setTimeout(res, 1000));
    expect(r.state.sent).toBe(frozenAt);
    r.state.auto = true;
    r.ack(frozenAt);
    expect(await r.until(() => r.state.out.includes('RAW-READY'), 60000)).toBe(true);   // every line is in; echo is off
    r.child.send({ type: 'input', data: 'q' });
    expect(await r.until(() => r.state.exited, 30000)).toBe(true);
    // WHY the first-difference message: a bare length mismatch could not say whether it was the macOS doubled "\r" or real duplicated output.
    expect(received(r).length, firstDifference(received(r), expected(lines))).toBe(expected(lines).length);
    expect(received(r)).toBe(expected(lines));
    expect(r.state.maxOwed).toBeLessThan(200_000 + 700_000);  // never more than the high mark plus reads already in flight
  }, 90000);

  // The second case holds the worker up past node-pty's 200 ms socket-destroy timer just as the program exits — what a
  // loaded CI machine did (the last 27 of 500 lines lost).
  it.skipIf(EXIT_DROPS_FINAL_WRITE).each([{ freezeMs: undefined }, { freezeMs: '300' }])('a program that exits while braked still delivers its last lines (worker held up for %o ms)', async ({ freezeMs }) => {
    const env: Record<string, string> = { YOUCODED_PTY_FLOW_HIGH: '6000', YOUCODED_PTY_FLOW_LOW: '2000', YOUCODED_PTY_FLOW_STALL_MS: '600000' };
    if (freezeMs) env.YOUCODED_PTY_TEST_EXIT_FREEZE_MS = freezeMs;
    const r = startReal(EXIT_LINES, env, PRODUCER_IN_PIECES);
    kids.push(r);
    r.state.auto = false;
    expect(await r.until(() => r.state.exited, 30000)).toBe(true);
    expect(received(r)).toBe(expected(EXIT_LINES));
  }, 60000);
});
