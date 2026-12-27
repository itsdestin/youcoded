// How pty-worker actually writes to the PTY. The cost is in the NUMBER of writes (chunking a plain
// paste turns it into hundreds, blocking input for seconds), so this counts them. pty-worker.js is a
// script with no exports whose require('node-pty') escapes vi.mock and spawns a real shell, so the
// shipped file is evaluated with a fake require and process (helpers/pty-worker-harness.ts).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { loadWorker, drain } from './helpers/pty-worker-harness';
import fs from 'node:fs';
import path from 'node:path';
import { INHERITED_SESSION_NAMES } from '../src/main/inherited-session-env';

describe('Claude Code specialist model launch default', () => {
  it('defaults subagents to Sonnet instead of inheriting an expensive conversation model', () => {
    expect(loadWorker().spawnedEnv.CLAUDE_CODE_SUBAGENT_MODEL).toBe('sonnet');
  });

  it('preserves an explicit subagent model from the launch environment', () => {
    expect(loadWorker('sonnet').spawnedEnv.CLAUDE_CODE_SUBAGENT_MODEL).toBe('sonnet');
  });
});

describe('the super-host\'s own settings stay out of a session', () => {
  it('a terminal or Claude session does not inherit them', () => {
    const own = { APPIMAGE: '/home/u/.local/bin/YouCoded.AppImage', YOUCODED_USER_DATA: '/d', YOUCODED_SUPERHOST_UPDATES: '1', YOUCODED_SUPERHOST_LAUNCHER: '1', ELECTRON_RUN_AS_NODE: '1', KEEP_ME: 'yes' };
    const { spawnedEnv } = loadWorker(undefined, own);
    for (const k of ['APPIMAGE', 'YOUCODED_USER_DATA', 'YOUCODED_SUPERHOST_UPDATES', 'YOUCODED_SUPERHOST_LAUNCHER', 'ELECTRON_RUN_AS_NODE']) expect(spawnedEnv[k], k).toBeUndefined();
    expect(spawnedEnv.KEEP_ME).toBe('yes');
  });
});

describe('a spawn message that names no command', () => {
  it('is refused as a failed start, logs why, and launches nothing — it never falls back to Claude Code', () => {
    const w = loadWorker();
    const programsBefore = w.spawnedPrograms.length;
    const sentBefore = w.fakeProcess.send.mock.calls.length;
    w.deliver({ type: 'spawn', args: [], cwd: '/tmp', cols: 80, rows: 24, sessionId: 'no-command' }); // no `command`
    expect(w.spawnedPrograms.length).toBe(programsBefore);
    expect(w.fakeProcess.send.mock.calls.slice(sentBefore).map((c: any[]) => c[0])).toEqual([{ type: 'exit', exitCode: 1 }]);
    expect(w.fakeProcess.stderr.write).toHaveBeenCalledWith(expect.stringContaining('named no command'));
  });
});

describe('a program that cannot be launched', () => {
  it('says why in the terminal and reports a failed exit instead of dying silently', () => {
    const w = loadWorker();
    const sentBefore = w.fakeProcess.send.mock.calls.length;
    w.failNextSpawn(new Error('posix_spawnp failed'));
    w.deliver({ type: 'spawn', command: '/no/such/program', args: [], cwd: '/tmp', cols: 80, rows: 24, sessionId: 'broken' });
    expect(w.fakeProcess.send.mock.calls.slice(sentBefore).map((c: any[]) => c[0])).toEqual([
      { type: 'data', data: expect.stringContaining('posix_spawnp failed') },
      { type: 'exit', exitCode: 1 },
    ]);
  });

  // Nothing in main kills a worker whose session ended on its own, so one that stays up lives until the app quits.
  it.each([['/no/such/program'], [undefined]])('ends the worker once the exit message is out (command %s)', (command) => {
    const w = loadWorker();
    if (command) w.failNextSpawn(new Error('posix_spawnp failed'));
    w.deliver({ type: 'spawn', command, args: [], cwd: '/tmp', cols: 80, rows: 24, sessionId: 'broken' });
    const [, flushed] = w.fakeProcess.send.mock.calls.filter((c: any[]) => c[0].type === 'exit').at(-1)!;
    expect(w.fakeProcess.exit).not.toHaveBeenCalled(); // not before the message has left
    flushed(null);
    expect(w.fakeProcess.exit).toHaveBeenCalledWith(0);
  });
});

describe('Claude control environment isolation', () => {
  const inherited = { YOUCODED_CC_CONTROL_URL: 'http://old-host', YOUCODED_CC_CONTROL_TOKEN: 'old-secret' };
  it('uses only this session\'s allowlisted bridge fields', () => {
    const { spawnedEnv } = loadWorker(undefined, inherited, process.platform, { controlEnv: { YOUCODED_CC_CONTROL_URL: 'http://127.0.0.1:1234', YOUCODED_CC_CONTROL_TOKEN: 'new-secret', PATH: 'untrusted-path' } });
    expect(spawnedEnv.YOUCODED_CC_CONTROL_TOKEN).toBe('new-secret');
    expect(spawnedEnv.YOUCODED_CC_CONTROL_URL).toBe('http://127.0.0.1:1234');
    expect(spawnedEnv.PATH).not.toBe('untrusted-path');
  });
  // An INHERITED bridge or session identity is removed by the two places that start a computer worker (pinned in starting-and-closing-chats.test.ts
  // and claude-login-start.test.ts). The worker removes them too, because a box (iPhone) worker is started with no environment of its own.
  it('takes out another session’s identity and control pair even when its starter did not (a box worker)', () => {
    const outer = Object.fromEntries([...INHERITED_SESSION_NAMES, 'YOUCODED_CC_CONTROL_URL', 'YOUCODED_CC_CONTROL_TOKEN', 'claudecode'].map((n) => [n, 'outer']));
    const { spawnedEnv } = loadWorker(undefined, { ...outer, SSH_AUTH_SOCK: '/run/agent' });
    expect(Object.keys(outer).filter((n) => n in spawnedEnv)).toEqual([]);
    expect(spawnedEnv.SSH_AUTH_SOCK).toBe('/run/agent');
  });
  it('keeps the same list as inherited-session-env.ts', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'pty-worker.js'), 'utf8');
    const list = JSON.parse(src.match(/const INHERITED_SESSION = (\[[^\]]*\]);/)![1].replace(/'/g, '"'));
    expect(list).toEqual([...INHERITED_SESSION_NAMES]);
  });
  it('does not give a shell the control bridge', () => {
    const { spawnedEnv } = loadWorker(undefined, {}, process.platform, { sessionId: '', controlEnv: inherited });
    expect(spawnedEnv.YOUCODED_CC_CONTROL_TOKEN).toBeUndefined();
    expect(spawnedEnv.YOUCODED_CC_CONTROL_URL).toBeUndefined();
  });
});

describe('queue-owned worker Enter lease', () => {
  const token = () => ({ attemptId: 'attempt-one', incarnation: 'live-one', boundarySeq: 1, expiresAt: Date.now() + 5000 });
  it('acquires behind older input and buffers newer ordinary writers until a safe release', async () => {
    const w = loadWorker(); const lease = token();
    w.deliver({ type: 'input', data: 'older' }); w.deliver({ type: 'queue-acquire', ...lease, requestId: 'acquire' });
    w.deliver({ type: 'input', data: 'newer' });
    await vi.waitFor(() => expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-worker-result', requestId: 'acquire', status: 'owned' })));
    expect(w.writes).toEqual(['older']);
    w.deliver({ type: 'queue-enter', ...lease, requestId: 'enter' });
    expect(w.writes).toEqual(['older', '\r']);
    w.deliver({ type: 'queue-release', ...lease, requestId: 'release', composerSafe: true });
    await vi.waitFor(() => expect(w.writes).toEqual(['older', '\r', 'newer']));
  });
  it('abandons only the owned lease, discards buffered old input, and accepts a fresh queue cycle', async () => {
    const w = loadWorker(); const lease = token();
    w.deliver({type:'queue-acquire',...lease,requestId:'acquire'});
    await vi.waitFor(()=>expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({requestId:'acquire',status:'owned'})));
    w.deliver({type:'input',data:'must-not-replay\r'});
    w.deliver({type:'queue-abandon',...lease,requestId:'abandon'});
    expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({requestId:'abandon',status:'released'}));
    w.deliver({type:'queue-enter',...lease,requestId:'late-enter'});
    const fresh={...token(),attemptId:'fresh',boundarySeq:2};
    w.deliver({type:'queue-acquire',...fresh,requestId:'fresh'});
    await vi.waitFor(()=>expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({requestId:'fresh',status:'owned'})));
    // Settle old buffered writes before asserting that neither body nor Enter survived abandonment.
    expect(w.writes).toEqual([]);
    w.deliver({type:'queue-abandon',...lease,requestId:'late-abandon'});
    w.deliver({type:'queue-enter',...fresh,requestId:'fresh-enter'});
    expect(w.writes).toEqual(['\r']);
    w.deliver({type:'queue-release',...fresh,composerSafe:true,requestId:'release'});
    w.deliver({type:'input',data:'manual'});
    await vi.waitFor(()=>expect(w.writes).toEqual(['\r','manual']));
  });
  it('rejects replayed acquire/Enter capabilities even after release without retaining an unbounded attempt list', async () => {
    const w = loadWorker(); const lease = token();
    w.deliver({ type: 'queue-acquire', ...lease, requestId: 'first' });
    await vi.waitFor(() => expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'first', status: 'owned' })));
    w.deliver({ type: 'queue-enter', ...lease, requestId: 'enter' });
    w.deliver({ type: 'queue-release', ...lease, requestId: 'release', composerSafe: true });
    w.deliver({ type: 'queue-acquire', ...lease, requestId: 'replay' });
    w.deliver({ type: 'queue-enter', ...lease, requestId: 'replayed-enter' });
    await Promise.resolve(); expect(w.writes).toEqual(['\r']);
    expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'replay', status: 'blocked' }));
  });
  it.each(['cancel', 'expiry', 'escape'])('revokes final Enter on %s without releasing unsafe staged input', async why => {
    const w = loadWorker(); const lease = token();
    w.deliver({ type: 'queue-acquire', ...lease, requestId: 'acquire' });
    await vi.waitFor(() => expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'acquire', status: 'owned' })));
    if (why === 'cancel') w.deliver({ type: 'queue-revoke', ...lease, requestId: 'revoke' });
    if (why === 'expiry') { const clock = vi.spyOn(Date, 'now').mockReturnValue(lease.expiresAt + 1); w.deliver({ type: 'queue-enter', ...lease, requestId: 'expired' }); clock.mockRestore(); }
    if (why === 'escape') w.deliver({ type: 'input', data: '\x1b' });
    w.deliver({ type: 'queue-enter', ...lease, requestId: 'late-enter' });
    w.deliver({ type: 'input', data: 'later-body' });
    await Promise.resolve(); expect(w.writes).toEqual(why === 'escape' ? ['\x1b'] : []);
    w.deliver({ type: 'queue-release', ...lease, requestId: 'unsafe', composerSafe: false });
    expect(w.fakeProcess.send).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'unsafe', status: 'blocked' }));
    w.deliver({ type: 'queue-release', ...lease, requestId: 'safe', composerSafe: true });
    await vi.waitFor(() => expect(w.writes).toContain('later-body'));
  });
});

describe('pty-worker handoff stop', () => {
  it('bounds the parent acknowledgment wait and exits on failed send or disconnect', async () => {
    vi.useFakeTimers();
    try {
      const timed = loadWorker();
      timed.deliver({ type: 'stop-for-handoff' });
      timed.exitPty();
      expect(timed.fakeProcess.exit).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      expect(timed.fakeProcess.exit).toHaveBeenCalledWith(1);
      const failed = loadWorker();
      failed.deliver({ type: 'stop-for-handoff' });
      failed.exitPty();
      failed.fakeProcess.send.mock.lastCall?.[1](new Error('IPC closed'));
      expect(failed.fakeProcess.exit).toHaveBeenCalledWith(1);
      const disconnected = loadWorker();
      disconnected.deliver({ type: 'stop-for-handoff' });
      disconnected.exitPty();
      disconnected.fakeProcess.emit('disconnect');
      expect(disconnected.fakeProcess.exit).toHaveBeenCalled();
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('asked again with force, a program that ignored the first stop is killed outright', () => {
    const { deliver, fakePty } = loadWorker();
    deliver({ type: 'stop-for-handoff' });
    deliver({ type: 'stop-for-handoff' });
    deliver({ type: 'stop-for-handoff', force: true });
    expect(fakePty.kill.mock.calls).toEqual([[], [process.platform === 'win32' ? undefined : 'SIGKILL']]);
  });

  it('parent receipt wins if it arrives before the transport callback', () => {
    const { deliver, fakeProcess, exitPty } = loadWorker();
    deliver({ type: 'stop-for-handoff' });
    exitPty();
    deliver({ type: 'handoff-exit-received' });
    fakeProcess.send.mock.lastCall?.[1](new Error('late callback'));
    expect(fakeProcess.exit.mock.calls).toEqual([[0]]);
  });

  it('never fabricates an exit acknowledgment if PTY kill throws', () => {
    const { deliver, fakePty, fakeProcess } = loadWorker();
    fakePty.kill.mockImplementationOnce(() => { throw new Error('PTY kill failed'); });
    expect(() => deliver({ type: 'stop-for-handoff' })).toThrow('PTY kill failed');
    expect(fakeProcess.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'exit' }), expect.anything());
  });

  // Card #134 (error inventory Backend row 5): node-pty reports a kill by signal as exit code 0 plus the signal.
  it('reports a PTY killed by a signal as a non-zero exit code, 128 plus the signal', () => {
    const { fakeProcess, exitPty } = loadWorker();
    exitPty({ exitCode: 0, signal: 9 });
    expect(fakeProcess.send).toHaveBeenCalledWith({ type: 'exit', exitCode: 137 }, expect.any(Function));
  });

  it('passes an ordinary exit code through unchanged', () => {
    const { fakeProcess, exitPty } = loadWorker();
    exitPty({ exitCode: 2, signal: 0 });
    expect(fakeProcess.send).toHaveBeenCalledWith({ type: 'exit', exitCode: 2 }, expect.any(Function));
  });

  it('waits for onExit and for exit IPC flush before exiting, refusing late input', async () => {
    const { deliver, writes, fakePty, fakeProcess, exitPty } = loadWorker();
    deliver({ type: 'input', data: 'queued turn\r' });
    deliver({ type: 'stop-for-handoff' });
    deliver({ type: 'input', data: 'late turn\r' });
    await Promise.resolve();
    expect(writes).toEqual([]);
    expect(fakePty.kill).toHaveBeenCalledTimes(1);
    expect(fakeProcess.exit).not.toHaveBeenCalled();
    exitPty();
    expect(fakeProcess.send).toHaveBeenCalledWith({ type: 'exit', exitCode: 0 }, expect.any(Function));
    expect(fakeProcess.exit).not.toHaveBeenCalled();
    fakeProcess.send.mock.lastCall?.[1](null);
    // IPC send callback only confirms enqueue/flush, not receipt by main.
    expect(fakeProcess.exit).not.toHaveBeenCalled();
    deliver({ type: 'handoff-exit-received' });
    expect(fakeProcess.exit).toHaveBeenCalledWith(0);
    deliver({ type: 'handoff-exit-received' });
    expect(fakeProcess.exit).toHaveBeenCalledTimes(1);
  });
});

describe('the language of a Mac terminal', () => {
  const none = { LANG: '', LC_ALL: '', LC_CTYPE: '' };

  it('is UTF-8 when the app was opened with no language setting', () => {
    expect(loadWorker(undefined, none, 'darwin').spawnedEnv.LANG).toBe('en_US.UTF-8');
  });

  it('keeps whatever is set, and is left alone elsewhere', () => {
    expect(loadWorker(undefined, { ...none, LANG: 'de_DE.UTF-8' }, 'darwin').spawnedEnv.LANG).toBe('de_DE.UTF-8');
    expect(loadWorker(undefined, { ...none, LC_ALL: 'C' }, 'darwin').spawnedEnv.LANG).toBe('');
    expect(loadWorker(undefined, none, 'linux').spawnedEnv.LANG).toBe('');
  });
});

// A terminal paste without bracketed-paste mode arrives as lines joined by \r. Claude's chat sends use \n.
describe('a pasted block of lines that ends in Enter', () => {
  const block = 'echo one line of a pasted block of commands\r'.repeat(3);

  it.each(['linux', 'win32'])('is written straight through, Enter included (%s)', async (platform) => {
    const { deliver, writes } = loadWorker(undefined, {}, platform);
    deliver({ type: 'input', data: block });
    deliver({ type: 'input', data: 'a' });
    await drain();
    expect(writes.join('')).toBe(block + 'a');
    if (platform === 'linux') expect(writes).toEqual([block, 'a']);
    else for (const w of writes) expect(Buffer.byteLength(w, 'utf8')).toBeLessThanOrEqual(56);
  });
});

describe('pty-worker writes', () => {
  let deliver: (msg: any) => void;
  let writes: string[];

  beforeEach(() => { ({ deliver, writes } = loadWorker()); });

  it('a 10 KB paste is ONE write, as it always was', async () => {
    // A terminal paste ends in the bracketed-paste terminator, not \r, so it
    // takes the passthrough. Chunking it there was the regression: 179 writes,
    // 30 ms apart, with everything else queued behind them.
    const paste = '\x1b[200~' + 'x'.repeat(10_000) + '\x1b[201~';
    deliver({ type: 'input', data: paste });
    await drain();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toBe(paste);
  });

  it('a keystroke is still one write', async () => {
    deliver({ type: 'input', data: 'a' });
    await drain(50);
    expect(writes).toEqual(['a']);
  });

  it('an arrow key escape is not split', async () => {
    deliver({ type: 'input', data: '\x1b[A' });
    await drain(50);
    expect(writes).toEqual(['\x1b[A']);
  });

  it('a short submit is still one atomic write', async () => {
    deliver({ type: 'input', data: 'hello\r' });
    await drain(50);
    expect(writes).toEqual(['hello\r']);
  });

  // The thresholds are BYTES on the pipe, not UTF-16 units: a short non-ASCII submit over the paste
  // threshold must take the echo-driven path, or its Enter becomes a literal newline.
  it('a short-looking non-ASCII submit that is over 56 BYTES is not written atomically', async () => {
    const body = '你好世界'.repeat(8);        // 32 chars, 96 bytes
    deliver({ type: 'input', data: body + '\r' });
    await drain(300);
    expect(writes.length).toBeGreaterThan(1);
    expect(writes.join('')).toBe(body);      // the \r is held for the echo, which never comes here
    for (const w of writes) expect(Buffer.byteLength(w, 'utf8')).toBeLessThanOrEqual(56);
  });

  it('a submit that is short in BYTES stays atomic even with non-ASCII in it', async () => {
    const text = 'héllo wörld\r';          // 14 bytes
    deliver({ type: 'input', data: text });
    await drain(50);
    expect(writes).toEqual([text]);
  });

  describe('the chunked channel, which only a shell session\'s initial command uses', () => {
    it('splits a long command so ConPTY cannot truncate it', async () => {
      const command = 'sudo install '.repeat(40);   // ~520 chars
      deliver({ type: 'input-chunked', data: command });
      await drain(1200);
      expect(writes.length).toBeGreaterThan(1);
      expect(writes.join('')).toBe(command);
      for (const w of writes) expect(w.length).toBeLessThanOrEqual(56);
    });

    it('a short command is still a single write', async () => {
      deliver({ type: 'input-chunked', data: 'sudo pacman -S rocm' });
      await drain(50);
      expect(writes).toEqual(['sudo pacman -S rocm']);
    });

    it('never splits a surrogate pair', async () => {
      // slice() cuts UTF-16 code units. A boundary inside an emoji or a non-BMP
      // path character would send two broken halves, and the shell would show
      // garbage in the command the user is about to press Enter on.
      const command = 'x'.repeat(55) + '\u{1F600}'.repeat(30);
      deliver({ type: 'input-chunked', data: command });
      await drain(1200);
      expect(writes.join('')).toBe(command);
      for (const w of writes) {
        const last = w.charCodeAt(w.length - 1);
        expect(last >= 0xd800 && last <= 0xdbff).toBe(false);   // no trailing lone high half
        const first = w.charCodeAt(0);
        expect(first >= 0xdc00 && first <= 0xdfff).toBe(false); // no leading lone low half
      }
    });
  });
});
