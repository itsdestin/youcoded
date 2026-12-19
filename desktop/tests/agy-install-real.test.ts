// agy-install-real.test.ts — YouCoded's REAL Antigravity install code against Google's REAL installer, on a real computer.
//
// WHY it exists: the in-app install had only ever run against fake installers (agy-install.test.ts). This file is what the
// `agy-install-check` workflow runs on GitHub's Windows, macOS (Apple silicon) and Linux runners, so "it works on macOS/Windows" rests
// on a real run (docs/agy-dependencies.md → "Before offering the in-app install on macOS or Windows").
// WHY skipped unless AGY_REAL_INSTALL=1: it downloads and installs a real program. On a developer's computer it never runs by accident.
//
// What it never does: sign in, open a browser, read or log anything in ~/.gemini. HOME (and on Windows USERPROFILE and LOCALAPPDATA)
// point at this run's own sandbox folder (vitest.config.ts), and Google's installers write only under those (read in install.sh /
// install.ps1), so the runner's real profile is never the target.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agyInstallerCommand, agyInstallPaths, findAgyProgram, runAgyInstaller } from '../src/main/agy/install';
import { AgyManager } from '../src/main/agy/manager';
import { REPORT_RUNTIME_ENV, REPORT_SOCKET_ENV, REPORT_TOKEN_ENV, reporterFiles } from '../src/main/agy/reporter-plugin';

const REAL = process.env.AGY_REAL_INSTALL === '1';
const WIN = process.platform === 'win32';
const sandbox = os.homedir(); // vitest.config.ts: this run's own folder, never the runner's profile

/** One line per fact, so the workflow log can be quoted in the report. */
const note = (what: string, data: unknown = '') => { console.log(`[agy-real] ${what}`, typeof data === 'string' ? data : JSON.stringify(data)); };

function run(file: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env: opts.env ?? process.env, cwd: opts.cwd, timeout: opts.timeout ?? 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException).code === 'number' ? (error as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Every process now running, as pid → parent pid. */
async function processTable(): Promise<Map<number, number>> {
  const table = new Map<number, number>();
  const out = WIN
    ? (await run('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'])).stdout
    : (await run('ps', ['-A', '-o', 'pid=,ppid='])).stdout;
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid > 0) table.set(pid, ppid);
  }
  return table;
}

function descendantsOf(root: number, table: Map<number, number>): number[] {
  const found: number[] = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const [pid, ppid] of table) if (ppid === parent && pid !== root && !found.includes(pid)) { found.push(pid); queue.push(pid); }
  }
  return found;
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/**
 * While `during` runs, keep a list of every process that was ever below this test process (except the lister itself), so that after a kill
 * we can check that none of them is still running. Returns the largest tree seen and every pid seen.
 */
async function watchTree<T>(during: () => Promise<T>): Promise<{ result: T; seen: Set<number>; largest: number }> {
  const seen = new Set<number>();
  let largest = 0;
  let stop = false;
  const listers = new Set<number>();
  const loop = (async () => {
    while (!stop) {
      const table = await processTable();
      const mine = descendantsOf(process.pid, table).filter((pid) => !listers.has(pid));
      // The lister (ps / powershell) is itself our child for a moment; leave it out by its name-independent trait: it is gone already.
      const real = mine.filter(alive);
      for (const pid of real) seen.add(pid);
      largest = Math.max(largest, real.length);
    }
  })();
  const result = await during();
  stop = true;
  await loop;
  return { result, seen, largest };
}

describe.runIf(REAL)("Google's real Antigravity installer, run by YouCoded's own code", () => {
  const localAppData = path.join(sandbox, 'AppData', 'Local');
  let installSeconds = 0;

  beforeAll(() => {
    // WHY: install.ps1 writes to %LOCALAPPDATA%\agy\bin; aim it at the sandbox so the runner's profile is not the target.
    if (WIN) { fs.mkdirSync(localAppData, { recursive: true }); process.env.LOCALAPPDATA = localAppData; }
    note('platform', { platform: process.platform, arch: process.arch, release: os.release(), node: process.version, sandbox });
  });

  const manager = () => new AgyManager({ accountLocked: false });

  it('is not there before (so the install below is a real one)', async () => {
    expect(await manager().findAgy()).toBeNull();
  });

  it("installs with Google's installer, and YouCoded finds agy at once, with no restart and no PATH change", async () => {
    const m = manager();
    const started = Date.now();
    const result = await m.install({ noticeAccepted: true });
    installSeconds = (Date.now() - started) / 1000;
    note('install result', { result, seconds: installSeconds });
    expect(result).toEqual({ success: true });
    const found = await m.findAgy();
    note('found', found);
    const expected = agyInstallPaths(process.platform, process.env, sandbox)[0];
    expect(found && path.resolve(found).toLowerCase()).toBe(path.resolve(expected).toLowerCase());
    // The app's PATH was not changed by the install: the program was found in Google's folder directly (findAgyProgram).
    expect((process.env.PATH ?? process.env.Path ?? '').toLowerCase()).not.toContain(path.dirname(expected).toLowerCase());
    expect(await findAgyProgram()).toBe(found);
    if (process.platform === 'darwin') {
      const xattr = await run('xattr', ['-l', found!]);
      note('macOS extended attributes on agy (quarantine must be absent)', xattr.stdout.trim() || '(none)');
      expect(xattr.stdout).not.toContain('com.apple.quarantine');
      const sign = await run('codesign', ['-dv', found!]);
      note('macOS codesign', (sign.stderr || sign.stdout).split('\n').filter((l) => /Authority|TeamIdentifier|Signature|Identifier/.test(l)).join(' | '));
    }
  }, 6 * 60_000);

  it('agy --version runs', async () => {
    const agy = (await manager().findAgy())!;
    // WHY updates off for this one command: the version is what is checked, not Google's background updater.
    const r = await run(agy, ['--version'], { env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } });
    note('agy --version', { code: r.code, stdout: r.stdout.trim(), stderr: r.stderr.trim().slice(0, 400) });
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/\d+\.\d+\.\d+/);
  }, 90_000);

  it("a second install is clean: YouCoded runs nothing, and Google's own installer says it is already there", async () => {
    expect(await manager().install({ noticeAccepted: true })).toEqual({ success: true });
    expect(await runAgyInstaller()).toEqual({ success: true });
    const command = agyInstallerCommand(process.platform)!;
    const again = await run(command.file, command.args, { timeout: 5 * 60_000 });
    note('installer, second time', { code: again.code, stdout: again.stdout.trim().slice(0, 600), stderr: again.stderr.trim().slice(0, 600) });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('already installed');
  }, 12 * 60_000);

  it("the time limit ends the WHOLE installer (every process it started), with the time-limit words, and then a full install works", async () => {
    // A fresh home, so the real installer has real work to do when the time limit cuts it.
    const fresh = fs.mkdtempSync(path.join(sandbox, 'fresh-'));
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA };
    process.env.HOME = fresh;
    if (WIN) { process.env.USERPROFILE = fresh; process.env.LOCALAPPDATA = path.join(fresh, 'AppData', 'Local'); fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true }); }
    try {
      // WHY a part of the measured full install: the cut then lands while the installer is still working.
      const limit = Math.max(1500, Math.round(installSeconds * 1000 * 0.4));
      const { result, seen, largest } = await watchTree(() => runAgyInstaller({ timeoutMs: limit }));
      note('cut by the time limit', { limitMs: limit, result, processesSeen: seen.size, largestTree: largest });
      expect(result).toEqual({ success: false, error: "Antigravity's installer didn't finish within 5 minutes." });
      expect(seen.size).toBeGreaterThan(0);
      const left = [...seen].filter(alive);
      note('still running after the answer', left);
      expect(left).toEqual([]);
      const full = await runAgyInstaller();
      note('install after the cut', full);
      expect(full).toEqual({ success: true });
      const target = agyInstallPaths(process.platform, process.env, fresh)[0];
      expect(fs.existsSync(target)).toBe(true);
    } finally {
      process.env.HOME = saved.HOME;
      if (WIN) { process.env.USERPROFILE = saved.USERPROFILE; process.env.LOCALAPPDATA = saved.LOCALAPPDATA; }
    }
  }, 12 * 60_000);

  it('the time limit ends a whole tree that is certain to have grandchildren (a stand-in installer in the same shell)', async () => {
    // WHY as well as the real cut above: Google's PowerShell installer does its downloads inside PowerShell itself, so at the moment of the
    // cut its tree may be one process. This stand-in always has a grandchild that would outlive a parent-only kill.
    const command = WIN
      ? { file: 'powershell.exe', args: ['-NoProfile', '-Command', 'Start-Process -NoNewWindow -FilePath cmd.exe -ArgumentList "/c","ping -n 600 127.0.0.1 >nul"; Start-Sleep -Seconds 600'] }
      : { file: 'bash', args: ['-c', '(sleep 600 &) ; sleep 600 & wait'] };
    const { result, seen, largest } = await watchTree(() => runAgyInstaller({ command, timeoutMs: 4000 }));
    note('stand-in cut', { result, processesSeen: seen.size, largestTree: largest });
    expect(result.success).toBe(false);
    expect(largest).toBeGreaterThanOrEqual(2);
    const left = [...seen].filter(alive);
    note('stand-in still running after the answer', left);
    for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* benign: already gone */ } }
    // On POSIX a `( … &)` child leaves the process group on purpose (it is re-parented to init), which no group kill can reach; that is
    // the escaped-child case install.ts answers within 3 s for. Everything that stayed in the tree must be gone.
    if (WIN) expect(left).toEqual([]);
  }, 60_000);

  afterAll(() => { note('done'); });
});

describe.runIf(REAL)("the reporter plugin's hook command, run as Antigravity runs it", () => {
  // WHY this way: Antigravity runs a hook only inside a signed-in chat, which these runs never have. Measured on agy 1.5.32 (Linux): a
  // plugin's hook commands run through `sh -c` in the plugin's folder with our variables set. On Windows the shell is NOT observed; this
  // runs it through `cmd.exe /d /s /c`, the usual Windows command shell (what Go's and Node's shell runs use).
  const payload = (() => {
    const line = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy', 'hook-sub.jsonl'), 'utf8').split('\n')
      .map((l) => (l.trim() ? JSON.parse(l) as Record<string, unknown> : null))
      .find((p) => p && p.hookEventName === 'PostToolUse' && p.rootConversationId !== p.conversationId)!;
    const { at: _at, ...rest } = line;
    return JSON.stringify(rest);
  })();

  async function runHook(command: string, files: Record<string, string>): Promise<{ exitMs: number; closeMs: number; stdout: string; report: string | null; reportMs: number | null }> {
    const dir = fs.mkdtempSync(path.join(sandbox, 'plugin-'));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    const socket = WIN ? `\\\\.\\pipe\\yc-agy-real-${process.pid}-${Date.now()}` : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's-')), 'r.sock');
    const token = 'test-token-not-secret';
    let report: string | null = null;
    let reportMs: number | null = null;
    const started = Date.now();
    let gotReport: () => void = () => {};
    const reported = new Promise<void>((r) => { gotReport = r; });
    const server = net.createServer((c) => { let buf = ''; c.on('data', (d) => { buf += d.toString('utf8'); }); c.on('end', () => { report = buf; reportMs = Date.now() - started; gotReport(); }); });
    await new Promise<void>((r) => server.listen(socket, r));
    const env = { ...process.env, [REPORT_SOCKET_ENV]: socket, [REPORT_TOKEN_ENV]: token, [REPORT_RUNTIME_ENV]: process.execPath };
    const shell = WIN ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] } : { file: '/bin/sh', args: ['-c', command] };
    const child = spawn(shell.file, shell.args, { cwd: dir, env, windowsHide: true, windowsVerbatimArguments: WIN, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    let exitMs = -1;
    const exited = new Promise<void>((r) => child.on('exit', () => { exitMs = Date.now() - started; r(); }));
    const closed = new Promise<number>((r) => child.on('close', () => r(Date.now() - started)));
    child.stdin.end(payload);
    await exited;
    const closeMs = await closed;
    await Promise.race([reported, new Promise((r) => setTimeout(r, 8000))]);
    server.close();
    return { exitMs, closeMs, stdout: stdout.trim(), report, reportMs };
  }

  it("returns {} at once and still sends its report (this system's command)", async () => {
    const files = reporterFiles(process.platform);
    const hooks = JSON.parse(files['hooks.json']) as { youcoded: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    const command = hooks.youcoded.PostToolUse[0].hooks[0].command;
    // Warm the runtime once (the first start after boot reads it from disk), then measure.
    await runHook(command, files);
    const r = await runHook(command, files);
    note('hook', { platform: process.platform, command, ...r, report: r.report && JSON.parse(r.report).event });
    expect(r.stdout).toBe('{}');
    expect(r.report).not.toBeNull();
    const sent = JSON.parse(r.report!) as { token: string; event: string; call: { name: string } };
    expect(sent).toMatchObject({ token: 'test-token-not-secret', event: 'PostToolUse', call: { name: 'read_file' } });
    // "At once": the hook's own shell has ended (and its output closed) before the report went out.
    expect(r.closeMs).toBeLessThanOrEqual(r.reportMs!);
  }, 60_000);

  it.runIf(WIN)('for comparison: the earlier Windows command, which waited for the runtime', async () => {
    const old = { ...reporterFiles('win32') };
    old['report.cmd'] = ['@echo off', 'set ELECTRON_RUN_AS_NODE=1', `"%${REPORT_RUNTIME_ENV}%" "%~dp0report.cjs" 2>nul || echo {}`, 'exit /b 0', ''].join('\r\n');
    const command = `if defined ${REPORT_SOCKET_ENV} (.\\report.cmd) else (echo {})`;
    await runHook(command, old);
    const r = await runHook(command, old);
    note('hook (earlier Windows command)', { ...r, report: r.report && JSON.parse(r.report).event });
  }, 60_000);
});
