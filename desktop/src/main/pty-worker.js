#!/usr/bin/env node
// PTY Worker — runs in a separate Node.js process (not Electron)
// so that node-pty uses Node's native binary, not Electron's.
// Communicates with the Electron main process via IPC (process.send).

const pty = require('node-pty');
const path = require('path');
const fs = require('fs');
const os = require('os');

// YOUCODED_PTY_TRACE=1 times every input, chunk write, CR and output chunk into
// ~/.claude/youcoded-pty-trace-<pid>.log (truncated per worker); no-op when unset.
const TRACE_ENABLED = !!process.env.YOUCODED_PTY_TRACE;
const TRACE_START_NS = process.hrtime.bigint();
let TRACE_FILE = null;
function traceMs() {
  return (Number(process.hrtime.bigint() - TRACE_START_NS) / 1e6).toFixed(3);
}
function tracePreview(s, n) {
  const max = n || 60;
  const str = typeof s === 'string' ? s : String(s);
  const trimmed = str.length > max ? str.slice(0, max) + '…' : str;
  return JSON.stringify(trimmed);
}
function trace(event, payload) {
  if (!TRACE_ENABLED) return;
  if (TRACE_FILE === null) {
    TRACE_FILE = path.join(os.homedir(), '.claude', `youcoded-pty-trace-${process.pid}.log`);
    try {
      fs.mkdirSync(path.dirname(TRACE_FILE), { recursive: true });
      fs.writeFileSync(TRACE_FILE, '');
    } catch { /* logging is best-effort */ }
  }
  const line = `[${traceMs()}ms pid=${process.pid}] ${event}${payload ? ' ' + payload : ''}\n`;
  try { fs.appendFileSync(TRACE_FILE, line); } catch { /* best-effort */ }
}

// Windows ConPTY needs an absolute path (macOS/Linux execvp takes a bare name).
// Node builtins only: this child process cannot read the asar, so no `which` package.
function resolveCommand(cmd) {
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';')
    : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const full = path.join(dir, cmd + ext);
      if (fs.existsSync(full)) return full;
    }
  }
  return cmd; // fallback to bare name (works on macOS/Linux via execvp)
}

// ── Output batching + flow control ──
// Never forward output unbounded: xterm silently drops input past ~50 M pending characters.
// Above FLOW_HIGH unacknowledged the PTY is paused. Units are UTF-16 length, as the renderer acks.
const COALESCE_MS = 4;
const COALESCE_MAX = 256 * 1024;
// Env overrides exist ONLY so tests can shrink the numbers (tests/terminal-output-flow.test.ts); the app never sets them.
const envNum = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const FLOW_HIGH = envNum('YOUCODED_PTY_FLOW_HIGH', 1024 * 1024);
const FLOW_LOW = envNum('YOUCODED_PTY_FLOW_LOW', 256 * 1024);
// No ack for this long while paused means a lost ack or a gone window: let one more FLOW_HIGH
// through, so the session trickles instead of freezing for good.
const FLOW_STALL_MS = envNum('YOUCODED_PTY_FLOW_STALL_MS', 15000);
const FLOW_POLL_MS = 25;
// Test seam only (never set by the app): the worker stands frozen this long just as the child exits
// while paused, as a loaded machine can make it — tests/terminal-output-flow.test.ts.
const TEST_EXIT_FREEZE_MS = envNum('YOUCODED_PTY_TEST_EXIT_FREEZE_MS', 0);
// How long node-pty's "destroy the output socket" is held back, once, for a PTY whose read side
// the brake has paused (see guardExitDrain).
const EXIT_DRAIN_MS = 1000;

let outBuf = '';
let outTimer = null;
let lastSendAt = 0;
let unacked = 0;
let flowPaused = false;
let flowDisabled = false;   // set once the PTY is exiting/killed: never pause again
let lastAckAt = 0;
let flowPoll = null;
let flowEverPaused = false; // this PTY's read side has been paused at least once

// Date.now(), not hrtime: fake timers in tests/terminal-output-flow.test.ts must drive it.
function nowMs() { return Date.now(); }

// WHY (two-computer run 19: "Worker stderr ... write EPIPE" logged as an ERROR when a chat moved away): the app ends a session by closing this worker's channel, and the terminal can still print a last chunk in the same
// instant. Sending it then raised an 'error' event nobody listened for, which prints a stack and, worse, looks like a failed write of the person's text. It is the terminal's OUTPUT going to a parent that is already gone:
// nothing of the person's is in it, and there is no one left to tell. The send is dropped quietly once the channel is closed.
process.on('error', (e) => { if (!e || (e.code !== 'EPIPE' && e.code !== 'ERR_IPC_CHANNEL_CLOSED')) throw e; });
function sendBatch(data) {
  unacked += data.length;
  lastSendAt = nowMs();
  if (process.connected === false) return;
  try { process.send({ type: 'data', data }); } catch (e) { if (!e || (e.code !== 'EPIPE' && e.code !== 'ERR_IPC_CHANNEL_CLOSED')) throw e; return; }
  if (!flowPaused && !flowDisabled && unacked >= FLOW_HIGH) pauseFlow();
}

function flushOut() {
  if (outTimer !== null) { clearTimeout(outTimer); outTimer = null; }
  if (outBuf === '') return;
  const data = outBuf;
  outBuf = '';
  sendBatch(data);
}

function onPtyData(data) {
  if (typeof data !== 'string') data = String(data);
  if (outBuf === '' && outTimer === null) {
    const since = nowMs() - lastSendAt;
    if (since >= COALESCE_MS) { sendBatch(data); return; }   // idle: no added latency
    outBuf = data;
    outTimer = setTimeout(flushOut, COALESCE_MS - since);
    return;
  }
  outBuf += data;
  if (outBuf.length >= COALESCE_MAX) flushOut();
}

// Unix node-pty destroys the output socket 200 ms after the child exits, dropping unread lines,
// so a paused PTY polls for the exit. These are node-pty internals; if they vanish,
// FLOW_STALL_MS still releases the pause.
function ptyHasExited() {
  try {
    if (!ptyProcess) return false;
    if (ptyProcess._boundClose || ptyProcess._emittedClose) return true;
    if (ptyProcess._agent && ptyProcess._agent._exitCode !== undefined) return true;
  } catch { /* internals changed — rely on the stall rule */ }
  return false;
}

function pauseFlow() {
  if (!ptyProcess || flowPaused) return;
  flowPaused = true;
  flowEverPaused = true;
  lastAckAt = nowMs();
  try { ptyProcess.pause(); } catch { flowPaused = false; return; }
  trace('FLOW_PAUSE', `unacked=${unacked}`);
  // Test seam: freeze the moment the exit is known — before this poll can see it, as a held-up
  // process would — so the poll's resume and node-pty's destroy come due together.
  if (TEST_EXIT_FREEZE_MS) {
    const spin = () => {
      if (!flowPaused) return;
      if (ptyProcess && ptyProcess._boundClose) { const t = nowMs(); while (nowMs() - t < TEST_EXIT_FREEZE_MS) { /* frozen */ } return; }
      setImmediate(spin);
    };
    setImmediate(spin);
  }
  flowPoll = setInterval(() => {
    if (ptyHasExited()) { disableFlow('exited'); return; }
    if (nowMs() - lastAckAt >= FLOW_STALL_MS) {
      trace('FLOW_STALL', `unacked=${unacked}`);
      unacked = 0;   // forget what was lost; the next FLOW_HIGH re-arms the brake
      resumeFlow();
    }
  }, FLOW_POLL_MS);
}

// A held-up worker runs the poll's resume and node-pty's destroy back to back, before any read.
// So the destroy of a once-braked PTY is held back ONCE (EXIT_DRAIN_MS) to read the tail.
// Unix only; any surprise in node-pty's internals leaves its own destroy alone.
function guardExitDrain(p) {
  try {
    const sock = p && p._socket;
    // WHY: UnixTerminal creates _boundClose only in its native exit callback.
    // Requiring it at spawn silently disabled the guard on every real Unix PTY.
    // So read it at destroy time below, never here.
    if (process.platform === 'win32' || !sock || typeof sock.destroy !== 'function') return;
    const destroy = sock.destroy.bind(sock);
    let held = false;
    sock.destroy = function (...args) {
      if (held || !flowEverPaused || !p._boundClose || p._emittedClose || sock.destroyed) return destroy(...args);
      held = true;
      trace('EXIT_DRAIN', 'holding the socket open to read the tail');
      disableFlow('exit-drain');
      const timer = setTimeout(() => { if (!sock.destroyed) destroy(...args); }, EXIT_DRAIN_MS);
      sock.once('close', () => clearTimeout(timer));
      return sock;
    };
  } catch { /* internals changed — node-pty's own destroy stands */ }
}

function resumeFlow() {
  if (!flowPaused) return;
  flowPaused = false;
  if (flowPoll !== null) { clearInterval(flowPoll); flowPoll = null; }
  try { if (ptyProcess) ptyProcess.resume(); } catch { /* socket already gone */ }
  trace('FLOW_RESUME', `unacked=${unacked}`);
}

// Permanently stop applying backpressure (child exiting, kill, handoff, parent gone).
function disableFlow(why) {
  flowDisabled = true;
  trace('FLOW_OFF', why);
  resumeFlow();
}

function onAck(msg) {
  lastAckAt = nowMs();
  const n = Number(msg.n);
  if (Number.isFinite(n) && n > 0) unacked = Math.max(0, unacked - n);
  if (flowPaused && unacked <= FLOW_LOW) resumeFlow();
}

let ptyProcess = null;
let bounceState = null;   // repaint nudge in progress: { c, r, superseded }
let bounceTimer = null;
// node-pty's resize throws once the PTY fd is closed (child exited, kill, hand-off) and nothing here catches it.
const ptyUsable = () => !!ptyProcess && !exitReported && !handoffStopping;
function safeResize(cols, rows) {
  try { ptyProcess.resize(cols, rows); return true; }
  catch (e) { trace('RESIZE_ERROR', e && e.message ? e.message : String(e)); return false; }
}
// Main's headless screen copy (session-screens.ts) lays text out at the size it is told, and the
// repaint nudge resizes only here. So flush old-size output first, then report the new size.
function resizeAndReport(cols, rows) {
  flushOut();
  if (!safeResize(cols, rows)) return false;
  try { process.send({ type: 'size', cols, rows }); } catch { /* parent gone */ }
  return true;
}
function cancelBounce() { if (bounceTimer !== null) { clearTimeout(bounceTimer); bounceTimer = null; } bounceState = null; }
let handoffStopping = false;
let exitReported = false;
let handoffExitTimer = null;
let handoffExitAcknowledged = false;
const HANDOFF_ACK_TIMEOUT_MS = 20000; // Parent's stop wait is 15s; still bounded if main disappears.

// Claude Code puts cursor and colour escapes between echoed characters.
function stripAnsi(s) {
  return s
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b./g, '');
}

// Serialized so one message's echo wait never matches another's echo bytes.
let inputQueue = Promise.resolve();
let inputGeneration = 0; // abandonment cancels buffered old writes without replaying them
// WHY: prompt.fill is outside this worker, but its final Enter must own the SAME
// input lane. Claim behind older input, hold newer writes, revoke out-of-band.
let queueLease = null;
let queueIncarnation = null;
let queueBoundaryHighWater = 0;
function queueWorkerReply(msg, status) {
  process.send({ type: 'queue-worker-result', requestId: msg.requestId, attemptId: msg.attemptId, status });
}
function queueTokenMatches(msg) {
  return queueLease && queueLease.attemptId === msg.attemptId && queueLease.incarnation === msg.incarnation && queueLease.boundarySeq === msg.boundarySeq && queueLease.expiresAt === msg.expiresAt;
}
function queueWorkerMessage(msg) {
  if (msg.type === 'queue-acquire') {
    if (queueLease || !ptyProcess || handoffStopping || typeof msg.attemptId !== 'string' || !msg.attemptId || typeof msg.incarnation !== 'string'
      || (queueIncarnation !== null && queueIncarnation !== msg.incarnation) || !Number.isSafeInteger(msg.boundarySeq) || msg.boundarySeq <= queueBoundaryHighWater
      || !Number.isFinite(msg.expiresAt) || msg.expiresAt <= Date.now() || msg.expiresAt - Date.now() > 30000) { queueWorkerReply(msg, 'blocked'); return; }
    // One producer incarnation per worker. A reloaded native module must reopen its
    // worker explicitly; it cannot reset this watermark and resurrect an old Enter.
    queueIncarnation = msg.incarnation; queueBoundaryHighWater = msg.boundarySeq;
    const lease = { attemptId: msg.attemptId, incarnation: msg.incarnation, boundarySeq: msg.boundarySeq, expiresAt: msg.expiresAt, active: false, revoked: false, entered: false, release: null };
    queueLease = lease;
    inputQueue = inputQueue.then(async () => {
      if (queueLease !== lease || lease.revoked || Date.now() >= lease.expiresAt || !ptyProcess || handoffStopping) { queueWorkerReply(msg, 'revoked'); return; }
      lease.active = true;
      const held = new Promise(resolve => { lease.release = resolve; });
      queueWorkerReply(msg, 'owned'); await held;
    }).catch(() => { queueWorkerReply(msg, 'unknown'); });
    return;
  }
  if (!queueTokenMatches(msg)) { queueWorkerReply(msg, 'stale'); return; }
  if (msg.type === 'queue-revoke') { queueLease.revoked = true; queueWorkerReply(msg, 'revoked'); return; }
  if (msg.type === 'queue-enter') {
    if (Date.now() >= queueLease.expiresAt) queueLease.revoked = true;
    if (!queueLease.active || queueLease.revoked || queueLease.entered || !ptyProcess || handoffStopping) { queueWorkerReply(msg, 'revoked'); return; }
    queueLease.entered = true; // exactly one write; a lost receipt is NOT permission for another Enter
    try { ptyProcess.write('\r'); queueWorkerReply(msg, 'entered'); } catch { queueLease.revoked = true; queueWorkerReply(msg, 'unknown'); }
    return;
  }
  if (msg.type === 'queue-abandon') {
    // WHY: native acknowledged the old identity cannot submit. Do NOT flush old
    // buffered input (possibly Enter) into the preserved human draft on release.
    const lease = queueLease; lease.revoked = true; inputGeneration++;
    queueLease = null; lease.release?.(); queueWorkerReply(msg, 'released'); return;
  }
  if (msg.type === 'queue-release') {
    // Expiry/revocation alone cannot release buffered ordinary input over an owned partial draft.
    if (msg.composerSafe !== true) { queueWorkerReply(msg, 'blocked'); return; }
    const lease = queueLease; queueLease = null; lease.revoked = true; lease.release?.(); queueWorkerReply(msg, 'released');
  }
}

// Claude Code treats one read of >= PASTE_THRESHOLD bytes ending in `\r` as a paste, so `\r`
// becomes a newline (version-coupled: test-conpty/snapshots). SAFE_ATOMIC_LEN leaves headroom.
const PASTE_THRESHOLD = 64;
const SAFE_ATOMIC_LEN = 56;
// ConPTY silently truncates writes over ~600 bytes; a chunk also stays below the paste threshold.
const CHUNK_SIZE = 56;
// Lets ConPTY drain between chunks; the final `\r` is gated on echo, not timing.
const CHUNK_DELAY_MS = 30;
// A cold-start Claude Code takes 6-7 s to first echo input.
const ECHO_TIMEOUT_MS = 12000;
const ECHO_TAIL_LEN = 16;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// The submit thresholds are BYTES on the pipe, never String.length: 30 CJK or emoji characters
// already cross the paste threshold, and their `\r` would arrive as a newline.
function byteLen(s) { return Buffer.byteLength(s, 'utf8'); }

async function writeChunked(body) {
  if (byteLen(body) <= CHUNK_SIZE) {
    if (!ptyProcess || handoffStopping) return;
    ptyProcess.write(body);
    trace('CHUNK', `k=1/1 len=${body.length}`);
    return;
  }
  // `for..of` walks code points, so a surrogate pair is never split across chunks.
  const chunks = [];
  let cur = '';
  for (const ch of body) {
    if (cur && byteLen(cur) + byteLen(ch) > CHUNK_SIZE) { chunks.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) chunks.push(cur);
  for (let i = 0; i < chunks.length; i++) {
    if (!ptyProcess || handoffStopping) return;
    ptyProcess.write(chunks[i]);
    trace('CHUNK', `k=${i + 1}/${chunks.length} len=${chunks[i].length}`);
    if (i < chunks.length - 1) await sleep(CHUNK_DELAY_MS);
  }
}

// True when `needle` appears in the ANSI-stripped output, false on timeout.
function waitForEcho(needle, timeoutMs) {
  return new Promise((resolve) => {
    if (!ptyProcess) { resolve(false); return; }
    let buf = '';
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { disposable.dispose(); } catch { /* node-pty version w/o dispose */ }
      resolve(ok);
    };
    const disposable = ptyProcess.onData((data) => {
      // Keep RAW bytes and strip the whole buffer: escape sequences arrive split across
      // chunks, and stripping per chunk leaves halves that hide a valid echo.
      buf += typeof data === 'string' ? data : String(data);
      if (buf.length > 50000) buf = buf.slice(-50000);
      if (stripAnsi(buf).includes(needle)) finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

async function handleInput(text) {
  if (!ptyProcess || handoffStopping) return;
  const endsCR = typeof text === 'string' && text.endsWith('\r');
  const inLen = typeof text === 'string' ? text.length : 0;
  trace('IN', `len=${inLen} endsCR=${endsCR} head=${tracePreview(text, 40)} tail=${tracePreview(typeof text === 'string' ? text.slice(-20) : '', 60)}`);

  // Passthrough, one write. Do NOT chunk: terminal pastes end in ESC[201~ and come through
  // here, and chunking blocks the input queue for seconds. See 'input-chunked' below.
  if (!endsCR) {
    ptyProcess.write(text);
    trace('PASSTHROUGH', `len=${inLen}`);
    return;
  }

  const body = text.slice(0, -1);

  // Atomic submit: below the paste threshold, so `\r` is a keystroke.
  if (byteLen(text) <= SAFE_ATOMIC_LEN) {
    ptyProcess.write(text);
    trace('ATOMIC', `len=${text.length} bytes=${byteLen(text)}`);
    return;
  }

  // A \r inside the body is a raw terminal paste (chat sends join lines with \n): the program echoes it as
  // separate lines, so the wait below would time out and drop the last Enter. Write it through.
  if (body.includes('\r')) {
    trace('RAW_PASTE', `len=${text.length}`);
    if (process.platform === 'win32') await writeChunked(text); // ConPTY truncates long writes
    else ptyProcess.write(text);
    return;
  }

  // Echo-driven submit: `\r` goes alone once the body's tail echoes back. On timeout NEVER write
  // a blind `\r`: a permission or question menu likely has focus and Enter would answer it.
  // The renderer's useSubmitConfirmation retry recovers a lost one.
  const tail = body.slice(Math.max(0, body.length - ECHO_TAIL_LEN));
  const echoStart = Date.now();
  trace('ECHO_WAIT', `tail=${tracePreview(tail, ECHO_TAIL_LEN)} timeout=${ECHO_TIMEOUT_MS}ms`);
  const echoPromise = waitForEcho(tail, ECHO_TIMEOUT_MS);
  await writeChunked(body);
  const echoed = await echoPromise;
  const echoMs = Date.now() - echoStart;
  if (!echoed) {
    trace('ECHO_TIMEOUT', `delayMs=${echoMs} — suppressing CR (renderer retry recovers)`);
    return;
  }
  trace('ECHO_OK', `delayMs=${echoMs}`);
  if (!ptyProcess || handoffStopping) return;
  ptyProcess.write('\r');
  trace('CR', 'after-echo');
}

// A worker with no PTY has nothing left to do, and main never kills one whose session ended by itself: it ends
// itself, once the exit message has left.
function reportFailedStart() {
  try { process.send({ type: 'exit', exitCode: 1 }, (error) => process.exit(error ? 1 : 0)); }
  catch { process.exit(1); }
}

process.on('message', (msg) => {
  switch (msg.type) {
    case 'queue-acquire': case 'queue-revoke': case 'queue-enter': case 'queue-release': case 'queue-abandon':
      queueWorkerMessage(msg); break;
    case 'spawn': {
      // No `|| 'claude'` fallback: a provider with no launch path must not silently become Claude.
      if (!msg.command) {
        // WHY stderr: the parent drains this pipe into its log ("Worker stderr"), so a refused start leaves a reason there
        // instead of a bare exit code 1 that looks like the program crashed.
        try { process.stderr.write('pty-worker: refusing to start — the spawn message named no command\n'); } catch { /* stderr gone */ }
        reportFailedStart();
        break;
      }
      let shell = resolveCommand(msg.command);
      let args = msg.args || [];
      // Also removed here because a box (iPhone) worker is a thread no starter cleaned. Must match
      // inherited-session-env.ts (pinned by pty-worker-writes.test.ts); this script cannot import it.
      const INHERITED_SESSION = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT'];
      const childEnv = { ...process.env };
      // WHY (review): the super-host's own settings (same rule as child-env.ts, repeated here because this file is plain JS) never reach a session; ELECTRON_RUN_AS_NODE would turn any Electron app a session starts into plain Node
      for (const key of Object.keys(childEnv)) {
        const upper = key.toUpperCase();
        if (INHERITED_SESSION.includes(upper) || upper.startsWith('YOUCODED_CC_CONTROL_')) delete childEnv[key];
        else if (key === 'YOUCODED_USER_DATA' || key === 'APPIMAGE' || key === 'ELECTRON_RUN_AS_NODE' || key.startsWith('YOUCODED_SUPERHOST_')) delete childEnv[key];
      }
      // WHY: only this parent-issued pair is admitted.
      if (msg.sessionId && msg.controlEnv) {
        for (const key of ['YOUCODED_CC_CONTROL_URL', 'YOUCODED_CC_CONTROL_TOKEN']) {
          if (typeof msg.controlEnv[key] === 'string') childEnv[key] = msg.controlEnv[key];
        }
      }
      // A Mac app opened from the Dock inherits no language setting, so programs treat text as plain ASCII.
      if (process.platform === 'darwin' && !childEnv.LANG && !childEnv.LC_ALL && !childEnv.LC_CTYPE) childEnv.LANG = 'en_US.UTF-8';
      // Linux: the program runs in its own systemd scope (own-scope.ts); same pid, so signals reach it.
      if (msg.scope && childEnv.XDG_RUNTIME_DIR && path.isAbsolute(shell)) {
        args = [...msg.scope.slice(1), shell, ...args];
        shell = msg.scope[0];
      }
      try {
        ptyProcess = pty.spawn(shell, args, {
          name: 'xterm-256color',
          cols: msg.cols || 120,
          rows: msg.rows || 30,
          cwd: msg.cwd || require('os').homedir(),
          env: {
            ...childEnv,
            // Claude Code subagents otherwise inherit the conversation's model, which can silently
            // multiply the bill. An explicit launch-environment choice wins.
            ...(msg.sessionId ? {
              CLAUDE_CODE_SUBAGENT_MODEL: childEnv.CLAUDE_CODE_SUBAGENT_MODEL || 'sonnet',
            } : {}),
            // Pass our session ID so hook scripts can include it in payloads
            CLAUDE_DESKTOP_SESSION_ID: msg.sessionId || '',
            // Pass the unique pipe name so relay.js connects to the right instance
            CLAUDE_DESKTOP_PIPE: msg.pipeName || '',
            // always set, so one this app inherited never reaches a chat; relay.js removes the file as it reads it
            YOUCODED_START_NOTE: msg.startNoteFile || '',
          },
        });
      } catch (err) {
        // Without this the throw kills the worker and nothing says why. The text goes to the terminal (which an ended chat keeps).
        const why = `Couldn't start ${msg.command}: ${(err && err.message) || err}`;
        try { process.stderr.write(`pty-worker: ${why}\n`); } catch { /* stderr gone */ }
        try { process.send({ type: 'data', data: `${why}\r\n` }); } catch { /* parent gone */ }
        reportFailedStart();
        break;
      }
      guardExitDrain(ptyProcess);

      ptyProcess.onData((data) => {
        // OUT after the CR of the same submit means the child was not draining the pipe.
        trace('OUT', `len=${typeof data === 'string' ? data.length : 0} head=${tracePreview(data, 60)}`);
        onPtyData(data);
      });

      ptyProcess.onExit(({ exitCode: reportedCode, signal }) => {
        // node-pty reports a signal kill (out of memory, crash) as exit code 0; report 128 + signal
        // so it never reads as a clean finish.
        const exitCode = signal ? 128 + Number(signal) : reportedCode;
        if (exitReported) return;
        exitReported = true;
        cancelBounce();
        trace('EXIT', `code=${exitCode}`);
        // WHY: the batch still waiting for its timer must reach main BEFORE the exit message,
        // or the last bytes of output (the final lines) would arrive after the session is gone.
        disableFlow('exit');
        flushOut();
        // WHY: send's callback means the frame was flushed, not that main
        // handled it. On handoff, wait for main's explicit receipt before exit
        // so a worker 'exit' event cannot overtake the PTY exit message there.
        // Bound the wait if main disappears without disconnect notification.
        if (handoffStopping) {
          handoffExitTimer = setTimeout(() => process.exit(1), HANDOFF_ACK_TIMEOUT_MS);
        }
        try {
          process.send({ type: 'exit', exitCode }, (error) => {
            if (handoffExitAcknowledged) return;
            if (error) { clearTimeout(handoffExitTimer); process.exit(1); }
            else if (!handoffStopping) process.exit(0);
          });
        } catch { clearTimeout(handoffExitTimer); process.exit(1); }
      });

      trace('SPAWN', `cmd=${shell} session=${msg.sessionId || ''} cols=${msg.cols || 120} rows=${msg.rows || 30}`);
      process.send({ type: 'spawned', pid: ptyProcess.pid });
      break;
    }
    case 'input': {
      if (handoffStopping) break;
      // Native Stop remains raw Escape; it revokes staged submission and bypasses
      // the held lane, never waits behind the Enter transaction it must cancel.
      if (queueLease && msg.data === '\x1b') { queueLease.revoked = true; if (ptyProcess) ptyProcess.write('\x1b'); break; }
      // Submit paths are in handleInput. Bracketed paste is not an option: Windows ConPTY
      // mangles the markers (test-conpty/harness.mjs).
      if (!ptyProcess) break;
      const generation = inputGeneration;
      inputQueue = inputQueue.then(() => { if (!handoffStopping && generation === inputGeneration) return handleInput(msg.data); }).catch((e) => {
        trace('INPUT_ERROR', e && e.message ? e.message : String(e));
      });
      break;
    }
    case 'input-chunked': {
      if (handoffStopping) break;
      // A shell's "Run in terminal" command is left unsubmitted yet must be chunked, or ConPTY
      // truncates it and the user runs half. Same inputQueue keeps keystroke order.
      if (!ptyProcess) break;
      const generation = inputGeneration;
      inputQueue = inputQueue.then(() => { if (!handoffStopping && generation === inputGeneration) return writeChunked(msg.data); }).catch((e) => {
        trace('INPUT_ERROR', e && e.message ? e.message : String(e));
      });
      break;
    }
    case 'ack': {
      // The terminal finished parsing `n` characters (relayed by main).
      onAck(msg);
      break;
    }
    case 'bounce': {
      // Repaint after a backlog cut: one column narrower, then back, unless a real resize arrived.
      // Never on Windows (ConPTY re-emits its whole buffer on every resize).
      if (!ptyUsable() || flowDisabled || process.platform === 'win32' || bounceState) break;
      const c = ptyProcess.cols, r = ptyProcess.rows;
      if (!(c > 2)) break;
      if (!resizeAndReport(c - 1, r)) break;          // bounceState is set only once the first half succeeded
      const st = { c, r, superseded: false };
      bounceState = st;
      bounceTimer = setTimeout(() => {
        bounceState = null; bounceTimer = null;
        if (ptyUsable() && !st.superseded) resizeAndReport(st.c, st.r);
      }, 120);
      break;
    }
    case 'resize': {
      if (bounceState) bounceState.superseded = true;   // a real resize wins over a repaint nudge in flight
      if (ptyUsable()) resizeAndReport(msg.cols, msg.rows);
      break;
    }
    case 'stop-for-handoff': {
      // WHY: unlike ordinary kill, no immediate disconnect or synthetic exit;
      // only node-pty's onExit callback may acknowledge this shutdown.
      // WHY force: the program ignored the first, polite kill. Windows' kill takes no signal and is already a hard one.
      if (handoffStopping) { if (msg.force && ptyProcess) ptyProcess.kill(process.platform === 'win32' ? undefined : 'SIGKILL'); break; }
      handoffStopping = true;
      cancelBounce();
      disableFlow('handoff');
      if (ptyProcess) ptyProcess.kill();
      break;
    }
    case 'handoff-exit-received': {
      if (handoffStopping && exitReported && !handoffExitAcknowledged) {
        handoffExitAcknowledged = true;
        clearTimeout(handoffExitTimer);
        process.exit(0);
      }
      break;
    }
    case 'kill': {
      disableFlow('kill');   // a paused read side would hold the exit open
      if (ptyProcess) ptyProcess.kill();
      break;
    }
  }
});

process.on('disconnect', () => {
  clearTimeout(handoffExitTimer);
  cancelBounce();
  flowDisabled = true;
  if (ptyProcess) ptyProcess.kill();
  process.exit(0);
});
