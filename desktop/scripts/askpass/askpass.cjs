'use strict';
// The process youcoded-askpass execs, as plain Node, that briefly holds the sudo password.
// CommonJS with no build step, run from a real file outside app.asar. Requires only core modules and
// koffi, so it can be audited by reading this file.
// Protocol v2, verify THEN harden THEN password: the app must read this process's exe, argv and
// environ while it is still readable (hardening makes them EACCES), and only then tells it to harden.
const fs = require('fs');
const net = require('net');
const path = require('path');

// sudo is untrusted input here: cap the line so a peer cannot grow the heap.
const MAX_LINE_BYTES = 4096;

/** Load this app's own koffi by path, never a bare require() that NODE_PATH could redirect. */
function requireKoffi() {
  const candidate = path.join(__dirname, '..', '..', 'node_modules', 'koffi');
  if (!fs.existsSync(candidate)) {
    throw new Error('koffi not found next to app root: ' + candidate);
  }
  return require(candidate);
}

/**
 * Make this process unreadable to other same-uid processes: after the app says so, before the
 * password arrives. Returns false, never throws, so callers fail closed.
 */
function hardenSelf() {
  let koffi;
  try {
    koffi = requireKoffi();
  } catch {
    return false;
  }
  try {
    if (process.platform === 'linux') {
      // prctl(PR_SET_DUMPABLE=4, 0): no core dumps, and ptrace needs CAP_SYS_PTRACE.
      const libc = koffi.load('libc.so.6');
      const prctl = libc.func(
        'int prctl(int option, unsigned long arg2, unsigned long arg3, unsigned long arg4, unsigned long arg5)',
      );
      const PR_SET_DUMPABLE = 4;
      return prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0;
    }
    if (process.platform === 'darwin') {
      // macOS: ptrace(PT_DENY_ATTACH=31), as ssh-agent does. Not verified on a real Mac.
      const libSystem = koffi.load('libSystem.B.dylib');
      const ptrace = libSystem.func(
        'int ptrace(int request, int pid, void *addr, int data)',
      );
      const PT_DENY_ATTACH = 31;
      return ptrace(PT_DENY_ATTACH, 0, 0, 0) === 0;
    }
    // No askpass elsewhere: fail closed rather than skip hardening.
    return false;
  } catch {
    return false;
  }
}

/**
 * PR_SET_DUMPABLE stops future attaches only, so also refuse if a tracer is already attached.
 * readStatus is injectable for tests (fs cannot be spied on here).
 */
function isTraced(readStatus = () => fs.readFileSync('/proc/self/status', 'utf8')) {
  if (process.platform !== 'linux') return false;
  try {
    const status = readStatus();
    const match = status.match(/^TracerPid:\s*(\d+)/m);
    // No match at all means we couldn't confirm we're untraced — fail
    // closed rather than assume the best.
    if (!match) return true;
    return match[1] !== '0';
  } catch {
    // Unreadable /proc/self/status is itself a reason not to trust this
    // process's isolation — fail closed.
    return true;
  }
}

// Verify-then-harden: a helper hardened before connecting could never be verified (see the top).
function main() {
  const socketPath = process.env.YOUCODED_ASKPASS_SOCKET;
  if (!socketPath) {
    // No socket to connect to means there is nothing this helper can do —
    // sudo will report "no password was provided", same as any other
    // failure path here.
    process.exit(1);
    return;
  }

  // One fixed buffer filled in place: Buffer.concat would abandon unzeroed copies of the password.
  const received = Buffer.alloc(MAX_LINE_BYTES);
  let receivedLen = 0;
  let finished = false;
  let socket = null;
  // The socket carries two different lines in turn; this says which comes next.
  let stage = 'awaiting-harden';

  // Every exit path goes through here, so the buffer is scrubbed exactly once.
  const finish = (code) => {
    if (finished) return;
    finished = true;
    // Best effort only: incoming chunks and the parsed password string cannot be zeroed.
    received.fill(0);
    receivedLen = 0;
    if (socket) {
      try {
        socket.destroy();
      } catch {
        // already gone — nothing to do
      }
    }
    process.exit(code);
  };

  socket = net.createConnection({ path: socketPath }, () => {
    // Send only this: the app takes the peer pid from the kernel, so nothing claimed here is trusted.
    socket.write('{"v":2}\n');
  });

  // Handle every complete line, keeping leftover bytes for the next.
  const drainLines = () => {
    for (;;) {
      if (finished) return;
      const newline = received.subarray(0, receivedLen).indexOf(0x0a); // '\n'
      if (newline === -1) return; // no complete line yet — wait for more data

      const lineBuf = received.subarray(0, newline);
      let reply;
      try {
        reply = JSON.parse(lineBuf.toString('utf8'));
      } catch {
        finish(1);
        return;
      }

      if (stage === 'awaiting-harden') {
        if (!reply || reply.harden !== true) {
          // Anything but {"harden":true} is refused; no password exists yet.
          finish(1);
          return;
        }
        // Harden here, after verification and before the password.
        if (!hardenSelf() || isTraced()) {
          finish(1);
          return;
        }
        // Shift any leftover bytes (the password line, if it somehow
        // arrived already) to the front before writing our reply, so
        // drainLines()'s next loop iteration sees them.
        received.copy(received, 0, newline + 1, receivedLen);
        receivedLen -= newline + 1;
        stage = 'awaiting-password';
        socket.write('{"hardened":true}\n');
        continue;
      }

      // stage === 'awaiting-password'
      if (reply && reply.ok === true && typeof reply.password === 'string') {
        // writeSync: no stream buffer may still hold the password at exit.
        const passwordBuf = Buffer.from(reply.password, 'utf8');
        const out = Buffer.concat([passwordBuf, Buffer.from('\n', 'utf8')]);
        try {
          fs.writeSync(1, out);
        } finally {
          // Wipe every buffer we own and drop the string.
          out.fill(0);
          passwordBuf.fill(0);
          reply.password = '';
          reply = null;
        }
        finish(0);
        return;
      }

      // {"ok":false,...} or any other shape: refuse silently.
      finish(1);
      return;
    }
  };

  socket.on('data', (chunk) => {
    if (finished) return;
    if (receivedLen + chunk.length > MAX_LINE_BYTES) {
      finish(1);
      return;
    }
    chunk.copy(received, receivedLen);
    receivedLen += chunk.length;
    drainLines();
  });

  // A transport error (ECONNREFUSED, EPIPE, ...) is the same as any other
  // "no password available" outcome from sudo's point of view.
  socket.on('error', () => finish(1));
  // No timeout of our own: a closed socket (ask withdrawn, app quit) is how this ends.
  socket.on('close', () => finish(1));
}

// So tests can require() this file without it running.
if (require.main === module) {
  main();
}

module.exports = { hardenSelf, isTraced, requireKoffi, main };
