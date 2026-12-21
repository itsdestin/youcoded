// PTY output batching + flow control in pty-worker.js (2026-10-04).
//
// WHY THIS EXISTS: a program that printed faster than the terminal could draw (a `cat` of a huge file) had
// its output forwarded instantly and without limit; xterm then silently threw most of it away — including
// the final lines and the prompt — while the app's main process stalled and the worker's memory grew.
// The fix is a brake in the worker: it counts characters handed to main that the terminal has not yet
// confirmed, stops reading the PTY above a high mark (so the program blocks, as on a slow real terminal)
// and resumes below a low mark. Part 1 drives the real file against a fake PTY with fake timers (exact,
// fast). Part 2 forks the real worker over a REAL node-pty and a real producer (Linux/macOS), to prove the
// kernel actually blocks the program and that the final bytes survive.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { loadWorker } from './helpers/pty-worker-harness';

const SMALL = { YOUCODED_PTY_FLOW_HIGH: '1000', YOUCODED_PTY_FLOW_LOW: '300', YOUCODED_PTY_FLOW_STALL_MS: '5000' };
const dataSent = (w: ReturnType<typeof loadWorker>) =>
  w.fakeProcess.send.mock.calls.filter((c: any[]) => c[0]?.type === 'data').map((c: any[]) => c[0].data as string);

describe('pty-worker output after the app closed its channel', () => {
  // WHY (two-computer run 19: "Worker stderr ... write EPIPE" when a chat moved away): a last terminal chunk arriving as the app ends the session must not raise an unhandled error.
  it('drops output quietly when the channel is closed or the send fails with EPIPE', () => {
    vi.useFakeTimers();
    const w = loadWorker();
    w.fakeProcess.send.mockImplementation(() => { const e: any = new Error('write EPIPE'); e.code = 'EPIPE'; throw e; });
    expect(() => w.emitData('last words')).not.toThrow();
    w.fakeProcess.connected = false; w.fakeProcess.send.mockClear();
    expect(() => w.emitData('after close')).not.toThrow();
    expect(w.fakeProcess.send).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('pty-worker output batching', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sends the first chunk after a quiet moment immediately (a keystroke echo pays nothing)', () => {
    vi.useFakeTimers();
    const w = loadWorker();
    w.emitData('echo');
    expect(dataSent(w)).toEqual(['echo']);
  });

  it('merges chunks that follow within a few milliseconds, in order, and sends the batch on the timer', () => {
    vi.useFakeTimers();
    const w = loadWorker();
    w.emitData('a');
    w.emitData('b'); w.emitData('c'); w.emitData('d');
    expect(dataSent(w)).toEqual(['a']);
    vi.advanceTimersByTime(4);
    expect(dataSent(w)).toEqual(['a', 'bcd']);
  });

  it('flushes at once when a batch reaches its size cap (no waiting on the timer)', () => {
    vi.useFakeTimers();
    const w = loadWorker();
    w.emitData('x');
    w.emitData('y'.repeat(150 * 1024));
    expect(dataSent(w).length).toBe(1);
    w.emitData('z'.repeat(150 * 1024));
    expect(dataSent(w).length).toBe(2);
    expect(dataSent(w)[1].length).toBe(300 * 1024);
  });

  it('never splits or drops a character: what was sent is exactly what was read', () => {
    vi.useFakeTimers();
    const w = loadWorker();
    const parts = ['😀', 'é', '\x1b[31m', 'red', '\x1b[0m', '字'.repeat(1000), 'tail'];
    for (const p of parts) { w.emitData(p); vi.advanceTimersByTime(1); }
    vi.advanceTimersByTime(10);
    expect(dataSent(w).join('')).toBe(parts.join(''));
  });
});

// WHY 'linux' on every worker below: the nudge is never made on Windows (the last test says so), and
// these tests defaulted to the machine's own platform — so on Windows CI all of them failed.
describe('pty-worker repaint nudge (after output was cut from a backlog)', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('shrinks the PTY by one column and puts the real size back', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    expect(w.fakePty.resize).toHaveBeenLastCalledWith(79, 24);
    vi.advanceTimersByTime(130);
    expect(w.fakePty.resize).toHaveBeenLastCalledWith(80, 24);
  });
  it('reports each size change to main IN STREAM ORDER: output made at the old size goes ahead of the size message', () => {
    // WHY: main's headless copy of the terminal (session-screens.ts) lays text out at the size it is told; the nudge must not leave it at the
    // wrong width while the program redraws (the send gate reads that copy).
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.emitData('x'); vi.advanceTimersByTime(10);
    w.emitData('old-size-text');                              // held in the 4 ms batch when the request lands
    w.deliver({ type: 'bounce' });
    vi.advanceTimersByTime(130);
    const seq = w.fakeProcess.send.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m?.type === 'data' || m?.type === 'size')
      .map((m: any) => (m.type === 'size' ? `size ${m.cols}x${m.rows}` : `data ${m.data}`));
    expect(seq).toEqual(['data x', 'data old-size-text', 'size 79x24', 'size 80x24']);
  });
  it('a real resize is reported too, and a superseded restore reports nothing', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.deliver({ type: 'resize', cols: 100, rows: 30 });
    vi.advanceTimersByTime(200);
    const sizes = w.fakeProcess.send.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m?.type === 'size').map((m: any) => `${m.cols}x${m.rows}`);
    expect(sizes).toEqual(['79x24', '100x30']);
  });
  it('does not fight a real resize that lands in between', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.deliver({ type: 'resize', cols: 100, rows: 30 });
    vi.advanceTimersByTime(130);
    expect(w.fakePty.cols).toBe(100);                       // the user's size stands, the stale restore never ran
    expect(w.fakePty.resize).not.toHaveBeenCalledWith(80, 24);
  });
  it('overlapping requests narrow only once and the restore goes back to the ORIGINAL size (never stuck one column narrow)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    vi.advanceTimersByTime(50);
    w.deliver({ type: 'bounce' });                           // a second request inside the window: ignored
    vi.advanceTimersByTime(200);
    expect(w.fakePty.resize.mock.calls).toEqual([[79, 24], [80, 24]]);
    expect(w.fakePty.cols).toBe(80);
    w.deliver({ type: 'bounce' });                           // and a later one works again
    vi.advanceTimersByTime(200);
    expect(w.fakePty.cols).toBe(80);
  });
  it('a viewer on another device resizing between the two halves keeps its size (the nudge never overrides it)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.deliver({ type: 'resize', cols: 50, rows: 20 });        // what a phone's session:resize becomes in the worker
    vi.advanceTimersByTime(200);
    expect(w.fakePty.cols).toBe(50);
    expect(w.fakePty.rows).toBe(20);
  });
  it('even a real resize to the nudged width itself wins (flagged, not guessed from the size)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.deliver({ type: 'resize', cols: 79, rows: 24 });
    vi.advanceTimersByTime(200);
    expect(w.fakePty.cols).toBe(79);
  });
  it('the child exiting inside the nudge window: no restore is attempted, nothing throws', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.fakePty.resize.mockImplementation(() => { throw new Error('ioctl(2) failed, EBADF'); });   // the fd is closed now
    w.exitPty();
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
    expect(w.fakePty.resize).toHaveBeenCalledTimes(1);        // only the narrowing; the restore never ran
  });
  it('a first half that throws leaves the nudge usable afterwards (state is set only after it succeeds)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.fakePty.resize.mockImplementationOnce(() => { throw new Error('EBADF'); });
    expect(() => w.deliver({ type: 'bounce' })).not.toThrow();
    w.deliver({ type: 'bounce' });                             // not blocked by a stale in-progress flag
    vi.advanceTimersByTime(200);
    expect(w.fakePty.cols).toBe(80);
  });
  it('a failing restore is swallowed (no worker crash)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'linux');
    w.deliver({ type: 'bounce' });
    w.fakePty.resize.mockImplementation(() => { throw new Error('EBADF'); });
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
  });
  it('no nudge during a hand-off stop or after the PTY exited; and a plain resize after exit does not throw', () => {
    vi.useFakeTimers();
    const h = loadWorker(undefined, {}, 'linux');
    h.deliver({ type: 'stop-for-handoff' });
    h.deliver({ type: 'bounce' });
    expect(h.fakePty.resize).not.toHaveBeenCalled();
    const e = loadWorker(undefined, {}, 'linux');
    e.exitPty();
    e.deliver({ type: 'bounce' });
    e.fakePty.resize.mockImplementation(() => { throw new Error('EBADF'); });
    expect(() => e.deliver({ type: 'resize', cols: 90, rows: 30 })).not.toThrow();
    expect(e.fakePty.resize).not.toHaveBeenCalled();
  });
  it('never on Windows (ConPTY re-emits its buffer on every resize)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, {}, 'win32');
    w.deliver({ type: 'bounce' });
    vi.advanceTimersByTime(130);
    expect(w.fakePty.resize).not.toHaveBeenCalled();
  });
});

describe('pty-worker flow control', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('pauses the PTY above the high mark and resumes only below the low mark', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(600)); vi.advanceTimersByTime(10);
    expect(w.fakePty.pause).not.toHaveBeenCalled();
    w.emitData('b'.repeat(600)); vi.advanceTimersByTime(10);      // 1200 owed >= 1000
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    w.deliver({ type: 'ack', n: 700 });                            // 500 owed: still above LOW
    expect(w.fakePty.resume).not.toHaveBeenCalled();
    w.deliver({ type: 'ack', n: 300 });                            // 200 owed: below LOW
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
  });

  it('does not pause again while already paused, and an over-acknowledgement never goes negative', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);
    w.emitData('b'.repeat(500)); vi.advanceTimersByTime(10);       // a read already in flight after the pause
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    w.deliver({ type: 'ack', n: 99999 });
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
    w.emitData('c'.repeat(900)); vi.advanceTimersByTime(10);       // owed starts from 0, not from a negative
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
  });

  it('a lost acknowledgement cannot freeze the session: after the stall time it lets more through and re-arms', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4900);
    expect(w.fakePty.resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
    w.emitData('b'.repeat(1200)); vi.advanceTimersByTime(10);      // and the brake comes back on
    expect(w.fakePty.pause).toHaveBeenCalledTimes(2);
  });

  it('an acknowledgement keeps the stall clock from running out (a slow but alive terminal is not "stalled")', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(2000)); vi.advanceTimersByTime(10);
    for (let i = 0; i < 4; i++) { vi.advanceTimersByTime(4000); w.deliver({ type: 'ack', n: 10 }); }
    expect(w.fakePty.resume).not.toHaveBeenCalled();
  });

  it('keystrokes and Ctrl+C reach the PTY while output is braked (input never waits behind output)', async () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(5000)); vi.advanceTimersByTime(10);
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
    w.deliver({ type: 'input', data: '\x03' });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.writes).toContain('\x03');
  });

  it('on exit the waiting batch is sent BEFORE the exit message and a paused PTY is let go', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);      // paused
    w.emitData('LAST LINES');                                      // sits in the batch
    w.exitPty();
    const types = w.fakeProcess.send.mock.calls.map((c: any[]) => c[0].type + (c[0].data === 'LAST LINES' ? ':last' : ''));
    expect(types.indexOf('data:last')).toBeGreaterThan(-1);
    expect(types.indexOf('data:last')).toBeLessThan(types.indexOf('exit'));
    expect(w.fakePty.resume).toHaveBeenCalled();
    w.emitData('b'.repeat(5000)); vi.advanceTimersByTime(10);      // never brakes again once exiting
    expect(w.fakePty.pause).toHaveBeenCalledTimes(1);
  });

  it('notices the child exiting while paused and lets the rest out (node-pty drops unread bytes 200 ms after exit)', () => {
    vi.useFakeTimers();
    const w = loadWorker(undefined, SMALL);
    w.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);
    expect(w.fakePty.resume).not.toHaveBeenCalled();
    (w.fakePty as any)._boundClose = true;                          // node-pty's "child exited, draining" flag
    vi.advanceTimersByTime(50);
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
  });

  it('installs exit drain before node-pty creates its exit flag and holds socket destruction only once', () => {
    vi.useFakeTimers();
    // WHY: UnixTerminal creates _boundClose ONLY in its exit callback, not at spawn.
    // Model that exact shape so the guard cannot silently opt out before a loaded exit.
    const socket = Object.assign(new EventEmitter(), { destroyed: false, destroy: vi.fn() });
    const originalDestroy = socket.destroy;
    const w = loadWorker(undefined, SMALL, 'linux', {}, { _socket: socket });
    expect('_boundClose' in w.fakePty).toBe(false);
    expect(socket.destroy).not.toBe(originalDestroy);
    w.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);
    (w.fakePty as any)._boundClose = true;
    socket.destroy();
    expect(originalDestroy).not.toHaveBeenCalled();
    expect(w.fakePty.resume).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(originalDestroy).toHaveBeenCalledTimes(1);
    socket.destroy();
    expect(originalDestroy).toHaveBeenCalledTimes(2); // no second drain delay
    socket.emit('close');
  });

  it('kill and handoff release a paused PTY so the exit is not held open', () => {
    vi.useFakeTimers();
    const k = loadWorker(undefined, SMALL);
    k.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);
    k.deliver({ type: 'kill' });
    expect(k.fakePty.resume).toHaveBeenCalledTimes(1);
    const h = loadWorker(undefined, SMALL);
    h.emitData('a'.repeat(1200)); vi.advanceTimersByTime(10);
    h.deliver({ type: 'stop-for-handoff' });
    expect(h.fakePty.resume).toHaveBeenCalledTimes(1);
  });
});

// ── Part 2: the real worker over a real PTY ─────────────────────────────────────────────────────
const WORKER = path.join(__dirname, '..', 'src', 'main', 'pty-worker.js');
const canRun = process.platform !== 'win32';

// The producer: writes `lines` numbered lines as fast as the terminal accepts, then a marker. A real
// blocking write(), like `cat` or a compiler — it stalls when the kernel's pty buffer is full.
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
`;
// The same flood, but the program stays open after its marker until it is sent a key. WHY (CI
// 2026-10-20, ubuntu: the last 80 lines lost): once released, the brake re-arms as normal, and if it
// is on at the moment the program exits, the system may discard the unread remainder — the
// exit-while-braked limit the two exit cases below are sized for. A test about the brake HOLDING and
// RELEASING keeps the program alive so it measures only that.
const PRODUCER_STAYS_OPEN = PRODUCER + `
process.stdin.setRawMode(true);
// WHY a sentinel (found 2026-10-22, load average ~90): raw mode is entered AFTER the marker goes out. A test that
// sent its release key the moment it saw the marker could beat that, and the terminal then ECHOED the key into
// the output (one extra "q" after the last line). The sentinel is written once echo is off, so a test waits on
// the program being ready for the key (a signal), never on time; received() removes it from the comparison.
fs.writeSync(1, 'RAW-READY');
process.stdin.once('data', () => process.exit(0));
`;
// The same lines in small pieces a few milliseconds apart, as a real program prints: the worker
// reads the first pieces, the brake goes on, and the rest waits UNREAD in the kernel when it exits.
const PRODUCER_IN_PIECES = `
const fs = require('fs');
const lines = Number(process.argv[1]);
const nap = new Int32Array(new SharedArrayBuffer(4));
for (let i = 0; i < lines; i += 10) {
  let buf = '';
  for (let k = i; k < Math.min(lines, i + 10); k++) buf += 'L' + k + ' ' + 'x'.repeat(40) + '\\n';
  if (i + 10 >= lines) buf += 'DONE-MARKER\\n';   // the end goes out with the last piece, in one write
  const b = Buffer.from(buf); let off = 0;
  while (off < b.length) { try { off += fs.writeSync(1, b, off, b.length - off); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }
  Atomics.wait(nap, 0, 0, 10);   // longer than the worker's 4 ms batching, so each piece is its own read
}
`;
// The two "program exits while the brake is on" cases: 150 lines (~6.8 KB) in 450-character pieces.
// The brake goes on after the 14th piece (HIGH 6000), so ONE piece (~475 characters with the end
// marker) is left unread when the program exits. WHY so small (measured on CI 2026-10-14): what the
// operating system keeps of an exited program's unread output differs — Linux 6.17 (GitHub's) kept
// only ~5 KB, discarding the rest inside the kernel before the worker could read it; the app cannot
// recover that (macOS: below). A remainder the system
// keeps tests what is the app's: that the worker reads it out before node-pty closes up.
const EXIT_LINES = 150;
// macOS discards a program's FINAL write when nobody is reading as it exits — any size (CI 2026-10-14:
// first the last 13 characters, then a whole 475-character piece). Nothing the app does can bring that
// back, so the two exit-while-braked cases run where the system keeps the remainder (Linux).
const EXIT_DROPS_FINAL_WRITE = process.platform === 'darwin';
const expected = (lines: number) => {
  let s = '';
  for (let i = 0; i < lines; i++) s += 'L' + i + ' ' + 'x'.repeat(40) + '\r\n';   // the tty turns \n into \r\n
  return s + 'DONE-MARKER\r\n';
};

const until = (pred: () => boolean, ms: number) => new Promise<boolean>((resolve) => {
  // WHY: Date.now includes system suspend / clock adjustments, but the child
  // and libuv timers cannot progress while suspended. Keep the SAME active-time budget.
  const t0 = performance.now();
  const check = () => { if (pred()) return resolve(true); if (performance.now() - t0 > ms) return resolve(false); setTimeout(check, 50); };
  check();
});

describe('PTY completion wait', () => {
  it('keeps waiting for the signal when the wall clock jumps forward', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(60_001);
    let checks = 0;
    try { expect(await until(() => ++checks === 2, 30_000)).toBe(true); }
    finally { clock.mockRestore(); }
  });
});

function startReal(lines: number, env: Record<string, string>, producer = PRODUCER) {
  return attachReal(fork(WORKER, [], { env: { ...process.env, ...env }, silent: true, execArgv: [] }), lines, producer);
}
function attachReal(child: ChildProcess, lines: number, producer = PRODUCER) {
  const state = { out: '', sent: 0, acked: 0, maxOwed: 0, messages: 0, exited: false, exitAfterLastData: false, auto: true, error: null as Error | null };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false, channelClosed = false;
  const sends = new Set<Promise<void>>();
  const send = (message: any, onError = (error: Error) => { state.error = error; }) => {
    let settle!: () => void;
    const pending = new Promise<void>(resolve => { settle = resolve; });
    sends.add(pending);
    try {
      child.send(message, error => {
        if (error) onError(error);
        settle();
      });
    } catch (error) {
      onError(error as Error);
      settle();
    }
    void pending.then(() => sends.delete(pending));
  };
  const clearAcks = () => { for (const timer of timers) clearTimeout(timer); timers.clear(); };
  const closed = () => { channelClosed = true; clearAcks(); };
  const ackError = (error: Error | null) => {
    if (!error) return;
    // WHY: connected can still be true when the kernel pipe has just closed.
    // A send callback owns that race; complete-byte/exit assertions still catch
    // an unexpectedly lost worker, while other IPC errors fail the test.
    if (['EPIPE', 'ERR_IPC_CHANNEL_CLOSED'].includes((error as NodeJS.ErrnoException).code ?? '')) closed();
    else state.error = error;
  };
  const ack = (n: number) => {
    if (stopped || channelClosed || state.exited || !child.connected) return;
    state.acked += n;
    send({ type: 'ack', n }, ackError);
  };
  const onMessage = (m: any) => {
    if (stopped) return;
    if (m.type === 'data') {
      state.out += m.data; state.sent += m.data.length; state.messages++;
      state.maxOwed = Math.max(state.maxOwed, state.sent - state.acked);
      if (state.auto && !state.exited && !channelClosed) {
        const timer = setTimeout(() => { timers.delete(timer); ack(m.data.length); }, 2);
        timers.add(timer);
      }
    } else if (m.type === 'exit') { state.exited = true; clearAcks(); }
  };
  child.on('message', onMessage); child.on('disconnect', closed); child.on('exit', closed);
  send({ type: 'spawn', command: process.execPath, args: ['-e', producer, String(lines)], cwd: process.cwd(), cols: 120, rows: 30 });
  const until = (pred: () => boolean, ms: number) => new Promise<boolean>((resolve, reject) => {
    // WHY: preserve active-time waiting across clock jumps while retaining master's IPC error handling.
    const t0 = performance.now();
    const check = () => { if (state.error) return reject(state.error); if (pred()) return resolve(true); if (stopped || performance.now() - t0 > ms) return resolve(false); setTimeout(check, 50); };
    check();
  });
  return {
    child, state, until, ack,
    stop: async () => {
      stopped = true; clearAcks(); child.off('message', onMessage);
      // WHY: clearing timers cannot cancel a send already handed to Node; drain its callback before checking errors.
      while (sends.size) await Promise.all([...sends]);
    },
  };
}

// What the program printed, as the terminal delivered it. WHY the macOS step: under a flood, macOS's
// terminal driver now and then emits a line ending's return twice ("\r\r\n" — 113 extra characters
// in 12 MB, at a few block edges, on macOS CI daily since 2026-10-08). That is the kernel's doing,
// passed through untouched; a lost or duplicated LINE still fails every comparison below.
const received = (r: { state: { out: string } }) => (process.platform === 'darwin' ? r.state.out.replace(/\r+\n/g, '\r\n') : r.state.out).replace('RAW-READY', '');
/** Where two long outputs first part, with the characters around it — a failure message, not a check. */
const firstDifference = (got: string, want: string) => {
  let i = 0;
  while (i < got.length && i < want.length && got[i] === want[i]) i++;
  return `first difference at ${i} of ${want.length}: expected …${JSON.stringify(want.slice(Math.max(0, i - 40), i + 20))}… got …${JSON.stringify(got.slice(Math.max(0, i - 40), i + 20))}…`;
};

describe('real PTY harness acknowledgement lifecycle', () => {
  afterEach(() => vi.useRealTimers());
  const fakeChild = (ackError?: NodeJS.ErrnoException, deferAck?: (callback: (error: Error | null) => void) => void) => {
    const child = new EventEmitter() as ChildProcess;
    Object.defineProperty(child, 'connected', { value: true });
    child.send = vi.fn((message: { type: string }, callback?: (error: Error | null) => void) => {
      if (message.type === 'ack' && deferAck && callback) deferAck(callback);
      else if (message.type === 'ack' && ackError) {
        if (callback) callback(ackError);
        else setTimeout(() => child.emit('error', ackError), 0);
      } else callback?.(null);
      return true;
    }) as unknown as ChildProcess['send'];
    return child;
  };
  it('handles the closed IPC race without an uncaught acknowledgement error', () => {
    vi.useFakeTimers();
    const child = fakeChild(Object.assign(new Error('closed pipe'), { code: 'EPIPE' }));
    const r = attachReal(child, 0);
    child.emit('message', { type: 'data', data: 'tail' });
    expect(() => vi.runAllTimers()).not.toThrow();
    expect(r.state.error).toBeNull(); void r.stop();
  });
  it('cancels delayed acknowledgements before teardown and retains unexpected send errors', async () => {
    vi.useFakeTimers();
    const child = fakeChild(), r = attachReal(child, 0);
    child.emit('message', { type: 'data', data: 'tail' });
    const stopped = r.stop(); vi.advanceTimersByTime(2); await stopped;
    expect(vi.mocked(child.send).mock.calls.filter(([message]) => (message as { type: string }).type === 'ack')).toHaveLength(0);
    const broken = attachReal(fakeChild(Object.assign(new Error('unexpected send failure'), { code: 'EINVAL' })), 0);
    (broken.child as EventEmitter).emit('message', { type: 'data', data: 'tail' });
    vi.advanceTimersByTime(2);
    await expect(broken.until(() => false, 10)).rejects.toThrow('unexpected send failure');
    await broken.stop();
  });
  it('drains an already-issued ACK callback before teardown checks send errors', async () => {
    vi.useFakeTimers();
    let complete!: (error: Error | null) => void;
    const child = fakeChild(undefined, callback => { complete = callback; });
    const r = attachReal(child, 0);
    child.emit('message', { type: 'data', data: 'tail' });
    vi.advanceTimersByTime(2);
    const stopping = r.stop();
    let drained = false;
    void stopping.then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    complete(Object.assign(new Error('late ACK send failure'), { code: 'EINVAL' }));
    await stopping;
    expect(r.state.error?.message).toBe('late ACK send failure');
  });
});

describe.skipIf(!canRun)('pty-worker flow control over a real PTY', () => {
  const kids: ReturnType<typeof startReal>[] = [];
  afterEach(async () => {
    const finished = kids.splice(0);
    // WHY: cancel queued ACKs, terminate the child, and drain issued send callbacks before asserting errors.
    for (const r of finished) { r.stop(); try { r.child.kill('SIGKILL'); } catch { /* gone */ } }
    for (const r of finished) await r.stop();
    for (const r of finished) expect(r.state.error).toBeNull();
  });

  it('delivers a large flood byte for byte, including the final line, with bounded memory in flight', async () => {
    const lines = 250_000;                                         // ~11 MB
    const r = startReal(lines, { YOUCODED_PTY_FLOW_HIGH: '200000', YOUCODED_PTY_FLOW_LOW: '50000' }, PRODUCER_STAYS_OPEN);
    kids.push(r);
    expect(await r.until(() => r.state.out.includes('RAW-READY'), 60000)).toBe(true); // after the marker, with echo off
    r.child.send({ type: 'input', data: 'q' });
    expect(await r.until(() => r.state.exited, 30000)).toBe(true);
    // WHY the first-difference message (2026-10-21): this failed once on Linux at load ~90 with ONE
    // extra character in 12 MB and passed alone; a bare length mismatch could not say whether it was a
    // doubled "\r" (the macOS kernel quirk normalized in received()) or real duplicated output.
    expect(received(r).length, firstDifference(received(r), expected(lines))).toBe(expected(lines).length);
    expect(received(r)).toBe(expected(lines));
    // Never more than the high mark plus the reads already in flight when the brake went on.
    expect(r.state.maxOwed).toBeLessThan(200_000 + 700_000);
  }, 90000);

  it('with no acknowledgements the program is actually blocked: output stops at the high mark', async () => {
    const lines = 250_000;
    const r = startReal(lines, { YOUCODED_PTY_FLOW_HIGH: '200000', YOUCODED_PTY_FLOW_LOW: '50000', YOUCODED_PTY_FLOW_STALL_MS: '600000' }, PRODUCER_STAYS_OPEN);
    kids.push(r);
    r.state.auto = false;
    // WHY a signal first (final review F55): "more than 100 000 sent" was a fixed 2.5 s guess,
    // which a busy machine can outrun. Wait for it, then settle so the reads already in flight
    // when the brake went on have landed before the frozen point is read.
    expect(await r.until(() => r.state.sent > 100_000, 60000)).toBe(true);
    // settle (negative assertion): what is in flight lands; the brake then holds the count below the bound.
    await new Promise((res) => setTimeout(res, 1000));
    const frozenAt = r.state.sent;
    expect(frozenAt).toBeLessThan(200_000 + 700_000);              // nowhere near the ~11 MB the program wants to print
    // settle: a NEGATIVE check — output that resumed would show up in this second; none should.
    await new Promise((res) => setTimeout(res, 1000));
    expect(r.state.sent).toBe(frozenAt);                           // and it stays stopped
    // Releasing it lets the rest through, complete.
    r.state.auto = true;
    r.ack(frozenAt);
    // Every line arrives while the program is still open; only then is it told to exit.
    expect(await r.until(() => r.state.out.includes('RAW-READY'), 60000)).toBe(true); // after the marker, with echo off
    r.child.send({ type: 'input', data: 'q' });
    expect(await r.until(() => r.state.exited, 30000)).toBe(true);
    expect(received(r)).toBe(expected(lines));
  }, 90000);

  it.skipIf(EXIT_DROPS_FINAL_WRITE)('a program that exits while the brake is on still delivers its last lines (no acknowledgements at all)', async () => {
    const lines = EXIT_LINES;
    const r = startReal(lines, { YOUCODED_PTY_FLOW_HIGH: '6000', YOUCODED_PTY_FLOW_LOW: '2000', YOUCODED_PTY_FLOW_STALL_MS: '600000' }, PRODUCER_IN_PIECES);
    kids.push(r);
    r.state.auto = false;
    expect(await r.until(() => r.state.exited, 30000)).toBe(true);
    expect(received(r)).toBe(expected(lines));
  }, 60000);

  // The same, with the worker held up past node-pty's 200 ms socket-destroy timer just as the program
  // exits — what a loaded CI machine did (the last 27 of 500 lines lost, 2026-10-14).
  it.skipIf(EXIT_DROPS_FINAL_WRITE)('the last lines survive the worker being held up as the program exits', async () => {
    const lines = EXIT_LINES;
    const r = startReal(lines, { YOUCODED_PTY_FLOW_HIGH: '6000', YOUCODED_PTY_FLOW_LOW: '2000', YOUCODED_PTY_FLOW_STALL_MS: '600000', YOUCODED_PTY_TEST_EXIT_FREEZE_MS: '300' }, PRODUCER_IN_PIECES);
    kids.push(r);
    r.state.auto = false;
    expect(await r.until(() => r.state.exited, 30000)).toBe(true);
    expect(received(r)).toBe(expected(lines));
  }, 60000);
});
