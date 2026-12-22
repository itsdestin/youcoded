import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { spawn, type ChildProcess } from 'child_process';

// The REAL youcoded-askpass wrapper and askpass.cjs, unmocked, against a real unix-socket server, under the
// Electron binary in ELECTRON_RUN_AS_NODE mode (what the wrapper sets in production).
const WRAPPER_PATH = path.join(__dirname, '..', 'scripts', 'askpass', 'youcoded-askpass');
const ASKPASS_CJS_PATH = path.join(__dirname, '..', 'scripts', 'askpass', 'askpass.cjs');
const ELECTRON_PATH = require('electron') as unknown as string;

interface HelperResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

/** Spawn the real wrapper with extra env and socket path; returns the child and a promise for its exit.
 *  `wrapperPath` may be a relocated copy (makeScratchScriptsAskpassDir). */
function spawnHelper(
  socketPath: string,
  extraEnv: NodeJS.ProcessEnv = {},
  wrapperPath: string = WRAPPER_PATH,
): { child: ChildProcess; done: Promise<HelperResult> } {
  const child = spawn(wrapperPath, [], {
    // process.env is the harness's environment; the wrapper's `env -i` drops it either way.
    env: { ...process.env, ...extraEnv, YOUCODED_ASKPASS_SOCKET: socketPath, YOUCODED_ASKPASS_RUNTIME: ELECTRON_PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = new Promise<HelperResult>((resolve) => {
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    child.stdout!.on('data', (d: Buffer) => { stdout = Buffer.concat([stdout, d]); });
    child.stderr!.on('data', (d: Buffer) => { stderr = Buffer.concat([stderr, d]); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

/** A throwaway unix socket directory + path, cleaned up by the caller. */
function makeSocketDir(): { dir: string; socketPath: string } {
  // macOS cuts a socket path off past 103 bytes, and the run's own temp folder is already most of that.
  const dir = fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'youcoded-askpass-test-'));
  return { dir, socketPath: path.join(dir, 'askpass.sock') };
}

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch `<root>/scripts/askpass/` with a byte-for-byte copy of the wrapper, so a test can stub
 *  askpass.cjs or omit node_modules without touching the real files. The wrapper finds its directory from
 *  `$0`, so its logic runs unmodified. */
function makeScratchScriptsAskpassDir(): { root: string; wrapperCopy: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-askpass-scratch-'));
  const scriptsAskpassDir = path.join(root, 'scripts', 'askpass');
  fs.mkdirSync(scriptsAskpassDir, { recursive: true });
  const wrapperCopy = path.join(scriptsAskpassDir, 'youcoded-askpass');
  fs.copyFileSync(WRAPPER_PATH, wrapperCopy);
  fs.chmodSync(wrapperCopy, 0o755);
  return { root, wrapperCopy };
}

/** A fake AskpassServer for protocol v2 (askpass.cjs's header explains the order): sends `{"harden":true}`,
 *  waits for `{"hardened":true}` (written only after hardenSelf() succeeds), then calls `onReady` with the
 *  connection so the test picks the final reply. */
function startFakeServer(
  socketPath: string,
  onReady: (conn: net.Socket, handshakeLine: string) => void,
): net.Server {
  const server = net.createServer((conn) => {
    let buf = Buffer.alloc(0);
    let stage: 'awaiting-v' | 'awaiting-hardened' = 'awaiting-v';
    let handshakeLine = '';
    conn.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        if (stage === 'awaiting-v') {
          handshakeLine = line;
          conn.write('{"harden":true}\n');
          stage = 'awaiting-hardened';
        } else {
          // This reply is {"hardened":true}; onReady owns the connection from here.
          onReady(conn, handshakeLine);
          return;
        }
      }
    });
  });
  server.listen(socketPath);
  return server;
}

// Platform skips: the feature starts only on Linux. These suites use a real Unix socket, /bin/sh and exec
// bits, which fail on Windows (EACCES, 30 s timeout) and macOS (peer-pid self-test, injected env var).
const NOT_LINUX = process.platform !== 'linux';
const IS_WINDOWS = process.platform === 'win32';

describe.skipIf(IS_WINDOWS)('askpass helper: (i) delivers the password on {ok:true}', () => {
  it('prints exactly the password, nothing else, and exits 0', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    const SENTINEL = 'sentinel-pw-6f3a9c';
    let handshakeLine = '';
    const server = startFakeServer(socketPath, (conn, line) => {
      handshakeLine = line;
      conn.write(JSON.stringify({ ok: true, password: SENTINEL }) + '\n');
    });
    const { done } = spawnHelper(socketPath);
    const result = await done;
    server.close();

    // The first message is the bare handshake: no pid or argv a spoofing peer could reuse.
    expect(handshakeLine).toBe('{"v":2}');
    expect(result.code).toBe(0);
    expect(result.stdout.toString('utf8')).toBe(SENTINEL + '\n');
    expect(result.stderr.toString('utf8')).toBe('');
  });
});

describe.skipIf(IS_WINDOWS)('askpass helper: (ii) refuses silently on anything else', () => {
  it('prints nothing and exits 1 on {ok:false}', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    const server = startFakeServer(socketPath, (conn) => {
      conn.write(JSON.stringify({ ok: false }) + '\n');
    });
    const { done } = spawnHelper(socketPath);
    const result = await done;
    server.close();

    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
  });

  it('prints nothing and exits 1 on a garbage (non-JSON) reply', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    const server = startFakeServer(socketPath, (conn) => {
      conn.write('this is not json at all\n');
    });
    const { done } = spawnHelper(socketPath);
    const result = await done;
    server.close();

    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
  });

  it('prints nothing and exits 1 when the socket closes with no reply', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    const server = startFakeServer(socketPath, (conn) => {
      conn.end(); // close right after the handshake, before any reply
    });
    const { done } = spawnHelper(socketPath);
    const result = await done;
    server.close();

    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
  });
});

describe.skipIf(IS_WINDOWS)('askpass helper: (iii) env -i blocks a caller-set loader hijack', () => {
  it('does not run a NODE_OPTIONS --require hook set by the spawning command', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    const markerPath = path.join(dir, 'hijack-ran.marker');
    const hookPath = path.join(dir, 'hook.js');
    // If env -i failed to scrub NODE_OPTIONS, this hook would run inside the verified helper before the
    // password is read, leaving a marker.
    fs.writeFileSync(hookPath, `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');`);

    const SENTINEL = 'sentinel-pw-env-i';
    const server = startFakeServer(socketPath, (conn) => {
      conn.write(JSON.stringify({ ok: true, password: SENTINEL }) + '\n');
    });
    // NODE_OPTIONS on the spawning process, as a Bash command setting it before `sudo` would.
    const { done } = spawnHelper(socketPath, { NODE_OPTIONS: `--require=${hookPath}` });
    const result = await done;
    server.close();

    expect(fs.existsSync(markerPath)).toBe(false);
    // The helper must still work normally once the hijack is neutralised —
    // env -i scrubbing NODE_OPTIONS must not also break the real runtime.
    expect(result.code).toBe(0);
    expect(result.stdout.toString('utf8')).toBe(SENTINEL + '\n');
  });
});

describe('askpass helper: (iv) makes itself non-dumpable before the password can arrive', () => {
  // PR_SET_DUMPABLE=0 closes same-uid ptrace and core dumps. Opening /proc/<pid>/mem hits the same kernel
  // check, so it is an outside proxy for "not dumpable". onReady fires only after {"hardened":true}, so the
  // ordering needs no sleep.
  it.skipIf(process.platform !== 'linux')(
    '/proc/<helper-pid>/mem is not openable from this (same-uid) test process while the helper is alive',
    async () => {
      const { dir, socketPath } = makeSocketDir();
      cleanupDirs.push(dir);
      let memCheckResult: { openable: boolean; code: string | null } | null = null;
      const server = startFakeServer(socketPath, (conn) => {
        try {
          const fd = fs.openSync(`/proc/${child.pid}/mem`, 'r');
          fs.closeSync(fd);
          memCheckResult = { openable: true, code: null };
        } catch (err) {
          memCheckResult = { openable: false, code: (err as NodeJS.ErrnoException).code ?? null };
        }
        conn.write(JSON.stringify({ ok: true, password: 'sentinel-pw-dumpable' }) + '\n');
      });
      const { child, done } = spawnHelper(socketPath);
      const result = await done;
      server.close();

      expect(memCheckResult).not.toBeNull();
      expect(memCheckResult!.openable).toBe(false);
      expect(memCheckResult!.code).toBe('EACCES');
      // Sanity: the reply still reached a working helper.
      expect(result.code).toBe(0);
      expect(result.stdout.toString('utf8')).toBe('sentinel-pw-dumpable\n');
    },
  );

  // Control: without prctl the same open succeeds, so the EACCES above is not ambient /proc sandboxing. The
  // "ready" stdout line proves the child is running.
  it.skipIf(process.platform !== 'linux')(
    'control: /proc/<pid>/mem of an ordinary (dumpable) same-uid child IS openable',
    async () => {
      const child = spawn(
        process.execPath,
        ['-e', "process.stdout.write('ready\\n'); setTimeout(() => {}, 5000);"],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      try {
        await new Promise<void>((resolve) => {
          child.stdout!.once('data', () => resolve());
        });
        const fd = fs.openSync(`/proc/${child.pid}/mem`, 'r');
        fs.closeSync(fd);
      } finally {
        child.kill();
      }
    },
  );
});

describe.skipIf(NOT_LINUX)('askpass wrapper: (T2-3) resulting environment is EXACTLY the two-variable allowlist', () => {
  // The helper's env must be EXACTLY {ELECTRON_RUN_AS_NODE, YOUCODED_ASKPASS_SOCKET}. /proc/<pid>/environ is
  // unreadable once hardened and reading it earlier is a race, so a copy of the real wrapper runs a stub
  // askpass.cjs that reports its own process.env.
  it('no other ambient variable (LD_PRELOAD, SSH_AUTH_SOCK, AWS-shaped, HOME, TERM, ...) survives into the child process env', async () => {
    const { root, wrapperCopy } = makeScratchScriptsAskpassDir();
    cleanupDirs.push(root);
    fs.writeFileSync(
      path.join(root, 'scripts', 'askpass', 'askpass.cjs'),
      "process.stdout.write(JSON.stringify(process.env));\n",
    );

    const child = spawn(wrapperCopy, [], {
      env: {
        ...process.env,
        // Ambient variables a real shell might carry, none allowed, including a loader hook besides NODE_OPTIONS.
        LD_PRELOAD: '/tmp/youcoded-test-does-not-exist.so',
        SSH_AUTH_SOCK: '/tmp/youcoded-test-fake-agent.sock',
        AWS_ACCESS_KEY_ID: 'AKIA-YOUCODED-TEST-FAKE',
        TERM: 'xterm-256color',
        YOUCODED_ASKPASS_SOCKET: '/tmp/youcoded-test-unused.sock',
        YOUCODED_ASKPASS_RUNTIME: ELECTRON_PATH,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const stdout = await new Promise<string>((resolve) => {
      let out = '';
      child.stdout!.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      child.on('close', () => resolve(out));
    });

    const env = JSON.parse(stdout) as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(['ELECTRON_RUN_AS_NODE', 'YOUCODED_ASKPASS_SOCKET'].sort());
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(env.YOUCODED_ASKPASS_SOCKET).toBe('/tmp/youcoded-test-unused.sock');
  });
});

describe.skipIf(IS_WINDOWS)('askpass helper: (T2-4) the password only arrives after hardening — never before', () => {
  // The helper enforces the order: verify, harden, then password. It accepts no password before being told
  // to harden and outputs nothing if never told.
  it('a server that sends the password without a harden step first: helper exits 1, prints nothing', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    // The password straight after the handshake, skipping {"harden":true}: refused unread.
    const server = net.createServer((conn) => {
      conn.on('data', () => {
        conn.write(JSON.stringify({ ok: true, password: 'should-never-print' }) + '\n');
      });
    });
    server.listen(socketPath);

    const { done } = spawnHelper(socketPath);
    const result = await done;
    server.close();

    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
  });

  it('a server that never sends {"harden":true} at all (closes instead) gets nothing back', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    // Closes after the handshake without ever asking the helper to harden.
    const server = net.createServer((conn) => {
      conn.on('data', () => conn.end());
    });
    server.listen(socketPath);

    const { done } = spawnHelper(socketPath);
    const result = await done;
    server.close();

    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
  });
});

describe.skipIf(NOT_LINUX)('askpass wrapper: (T2-5) ulimit -c 0 actually zeroes the core-dump limit', () => {
  // `ulimit -c 0` in the wrapper must override an inherited unlimited (rlimits survive exec).
  // /proc/<pid>/limits is not gated by dumpability, so it is read inside onReady.
  it('resulting process has "Max core file size" 0/0 even though the spawning shell set it unlimited', async () => {
    const { dir, socketPath } = makeSocketDir();
    cleanupDirs.push(dir);
    let limitsLine: string | undefined;
    const server = startFakeServer(socketPath, (conn) => {
      const limits = fs.readFileSync(`/proc/${child.pid}/limits`, 'utf8');
      limitsLine = limits.split('\n').find((l) => l.includes('core file'));
      conn.write(JSON.stringify({ ok: true, password: 'sentinel-pw-ulimit' }) + '\n');
    });

    const child = spawn('sh', ['-c', 'ulimit -c unlimited; exec "$0"', WRAPPER_PATH], {
      env: { ...process.env, YOUCODED_ASKPASS_SOCKET: socketPath, YOUCODED_ASKPASS_RUNTIME: ELECTRON_PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = await new Promise<HelperResult>((resolve) => {
      let stdout = Buffer.alloc(0);
      child.stdout!.on('data', (d: Buffer) => { stdout = Buffer.concat([stdout, d]); });
      child.on('close', (code) => resolve({ code, stdout, stderr: Buffer.alloc(0) }));
    });
    server.close();

    expect(limitsLine).toBeDefined();
    // "Max core file size        0                    0                    bytes"
    expect(limitsLine).toMatch(/Max core file size\s+0\s+0\s/);
    // Sanity: the wrapper still worked normally.
    expect(result.code).toBe(0);
    expect(result.stdout.toString('utf8')).toBe('sentinel-pw-ulimit\n');
  });
});

describe('askpass.cjs: (T2-6) isTraced() refuses when a tracer is already attached', () => {
  // A tracer attached before prctl() is not severed by it; attaching one in a test is a race, so only the
  // parsing is pinned. require() is safe (the require.main guard), and `readStatus` is injected because
  // vitest cannot spy on `fs` exports.
  const askpass = require(ASKPASS_CJS_PATH) as { isTraced: (readStatus?: () => string) => boolean };

  // Linux only: elsewhere isTraced() returns before calling readStatus.
  it.skipIf(process.platform !== 'linux')('refuses (returns true) when TracerPid is non-zero', () => {
    expect(askpass.isTraced(() => 'Name:\tnode\nState:\tS (sleeping)\nTracerPid:\t4242\nUid:\t1000\t1000\t1000\t1000\n')).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('allows (returns false) when TracerPid is 0', () => {
    expect(askpass.isTraced(() => 'Name:\tnode\nState:\tR (running)\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n')).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('fails closed (returns true) when the status text has no TracerPid line at all', () => {
    expect(askpass.isTraced(() => 'Name:\tnode\nState:\tR (running)\n')).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('fails closed (returns true) when /proc/self/status is unreadable', () => {
    expect(askpass.isTraced(() => { throw new Error('ENOENT: no such file or directory'); })).toBe(true);
  });

  it('does not false-positive against this test process\'s own real, untraced /proc/self/status', () => {
    // No mock here — this is the real isTraced() reading this actual test
    // process's real /proc/self/status, which the whole suite already runs
    // under (vitest does not attach a ptrace-style tracer to its workers).
    expect(askpass.isTraced()).toBe(false);
  });
});

describe('askpass helper: (v) packaged-layout koffi resolution', () => {
  // Packaged, askpass.cjs resolves koffi two levels up (app.asar.unpacked/node_modules, per asarUnpack); the
  // unpackaged run above exercises the same relative path. Building an asar needs @electron/asar, which is
  // not a dependency.
  it.skip('requires @electron/asar (not a devDependency here) to build a real app.asar/app.asar.unpacked tree — skipped, see comment above', () => {});
});
