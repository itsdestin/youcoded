// The small plugin YouCoded adds to Antigravity, and keeping it installed. Antigravity runs its hooks after every tool call
// and tells YouCoded what ACP does not: which sub-agent belongs to which call, what each has done, and what a web search found.
// WHY nothing runs BEFORE a tool (no PreToolUse hook): such a hook decides whether the tool may run, and older versions took our
// "no decision" answer as a refusal. One that only runs afterwards cannot refuse, change or hold back a call on any version.
// Measured on agy 1.5.32: a plugin's hook commands run through `sh -c` in the plugin's own folder, with our variables set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGY_PLUGIN_OLDEST, type AgyNotice, type AgyReporterResult, type AgyReporterStatus } from '../../shared/agy-notice';
import { atomicWrite } from '../atomic-write';
import { buildAgyEnv } from './acp-client';
import { isRecord } from './acp-types';
import { atMost, failureKind } from './helpers';
import { AgyCommandError, runAgyPlugin, type AgyRunner, type RunOutcome } from './plugin-runner';
import { createStage, removeStage } from './skills-staging';

export const REPORTER_PLUGIN = 'youcoded-reporter';
/** Raise this with ANY change to the files below: an installed copy is replaced only by a newer version (agy-reporter-plugin.test.ts pins it). */
export const REPORTER_VERSION = '1.0.1';
export const REPORTER_STATE_FILE = 'agy-reporter.json';
/**
 * The oldest Antigravity the plugin is used with. From its own change list: before 1.5.30 a hook's plain `{}` could count as a refusal,
 * before 1.5.25 a failing hook blocked the tool, before 1.5.22 a hook was not told the result or whose sub-agent it ran in.
 */
const OLDEST_AGY = AGY_PLUGIN_OLDEST;
/**
 * SWITCH: false = never installed on Windows. WHY: there the hook cannot return at once, as POSIX_COMMAND does. Measured on GitHub's
 * Windows runner (agy-install-check workflow, tests/agy-install-real.test.ts): WINDOWS_COMMAND works (answers {}, the report arrives)
 * but holds each tool call about 60-120 ms while the runtime starts (two runs), against 2-12 ms on macOS and Linux. Starting the runtime beside it
 * (`start "" /b`) ends cmd in 21-44 ms, yet the runtime inherits cmd's copy of agy's output pipe, which stays open until it finishes, and
 * agy (a Go program) waits for that pipe as well as the process. Whether ~0.1 s per tool call is acceptable is a product call.
 * Antigravity's own shell for hooks on Windows was never observed (no hook runs without a signed-in chat).
 */
const INSTALL_ON_WINDOWS = false;

/** Set on the `agy` process of a YouCoded chat, and so on its hooks. WHY not YOUCODED_*: buildAgyEnv never passes those to agy. */
export const REPORT_SOCKET_ENV = 'YC_AGY_REPORT_SOCKET';
export const REPORT_TOKEN_ENV = 'YC_AGY_REPORT_TOKEN';
/** The app's own program, run as Node. WHY not `node` from PATH: many people have none, and a Mac app's PATH often misses it. */
export const REPORT_RUNTIME_ENV = 'YC_AGY_REPORT_RUNTIME';

// WHY an embedded string, as the other scripts handed to outside programs (claude-code-mcp.ts): nothing to unpack from the installer.
// No template literals inside. Sizes: everything sent stays below report-channel.ts MAX_LINE_BYTES.
const REPORT_JS = String.raw`'use strict';
// YouCoded's reporter for Antigravity. Sends what a sub-agent or web search did to the YouCoded chat that started it, and to nothing
// else. Prints {} (no decision) and exits 0 whatever happens.
var net = require('net');
var socketPath = process.env.YC_AGY_REPORT_SOCKET;
var token = process.env.YC_AGY_REPORT_TOKEN;
var MAX_INPUT = 16 * 1024 * 1024;
var finished = false;
function finish() {
  if (finished) return;
  finished = true;
  process.stdout.on('error', function () { process.exit(0); });
  process.stdout.write('{}', function () { process.exit(0); });
}
process.on('uncaughtException', finish);
setTimeout(finish, 1000);
function clip(text, max) { return text.length > max ? text.slice(0, max) + '\n[shortened by YouCoded]' : text; }
function args(value, maxOne, maxAll) {
  var json = JSON.stringify(value || {}, function (key, v) { return typeof v === 'string' ? clip(v, maxOne) : v; });
  return json.length > maxAll ? {} : JSON.parse(json);
}
// Antigravity's main agent is already visible to YouCoded; only these of its calls carry something more. They are also the calls whose
// text is worth keeping long (a sub-agent's report, what a search found); any other step is kept short, as the chat saves it.
var TOLD_CALLS = { invoke_subagent: 1, search_web: 1, send_message: 1 };
function report(input) {
  var p = JSON.parse(input), call = p.toolCall;
  var root = p.rootConversationId || p.conversationId;
  if (root === p.conversationId && !(p.hookEventName === 'PostToolUse' && call && TOLD_CALLS[call.name])) return null;
  var long = call && TOLD_CALLS[call.name];
  var out = { v: 1, token: token, event: p.hookEventName, root: root, conversation: p.conversationId };
  if (call) out.call = { id: call.id, name: call.name, args: long ? args(call.args, 32000, 48000) : args(call.args, 4000, 16000) };
  if (typeof p.result === 'string') out.result = clip(p.result, long ? 32000 : 8000);
  if (typeof p.error === 'string' && p.error) out.error = clip(p.error, 2000);
  if (typeof p.fullyIdle === 'boolean') out.idle = p.fullyIdle;
  if (p.terminationReason) out.reason = String(p.terminationReason);
  return JSON.stringify(out) + '\n';
}
if (!socketPath || !token) finish();
else {
  var chunks = [], size = 0;
  process.stdin.on('error', finish);
  process.stdin.on('data', function (c) { size += c.length; if (size > MAX_INPUT) finish(); else chunks.push(c); });
  process.stdin.on('end', function () {
    if (finished) return;
    var line = report(Buffer.concat(chunks).toString('utf8'));
    if (!line) { finish(); return; }
    var client = net.createConnection(socketPath, function () { client.end(line, finish); });
    client.on('error', finish);
  });
}
`;

// WHY the check is in the shell: outside a YouCoded chat no program is started at all. WHY in the background on macOS and Linux: agy
// waits for a hook before it goes on, and starting the runtime takes tens of milliseconds; a report must not slow the work it describes.
// (Reports can then arrive out of order; subagents.ts expects that.) `<&3` because a background job's own stdin is /dev/null.
const POSIX_COMMAND = `if [ -n "$${REPORT_SOCKET_ENV}" ]; then exec 3<&0; ELECTRON_RUN_AS_NODE=1 "$${REPORT_RUNTIME_ENV}" ./report.cjs <&3 >/dev/null 2>&1 & fi; echo '{}'`;
// WHY a .cmd file: the quoted program path then never passes through agy's own command line, where cmd.exe can misread quotes.
const WINDOWS_COMMAND = `if defined ${REPORT_SOCKET_ENV} (.\\report.cmd) else (echo {})`;
const REPORT_CMD = ['@echo off', 'set ELECTRON_RUN_AS_NODE=1', `"%${REPORT_RUNTIME_ENV}%" "%~dp0report.cjs" 2>nul || echo {}`, 'exit /b 0', ''].join('\r\n');

/** Every file of the plugin for one operating system. */
export function reporterFiles(platform: NodeJS.Platform): Record<string, string> {
  const hook = { type: 'command', command: platform === 'win32' ? WINDOWS_COMMAND : POSIX_COMMAND, timeout: 3 };
  const perTool = [{ matcher: '*', hooks: [hook] }];
  return {
    'plugin.json': `${JSON.stringify({ name: REPORTER_PLUGIN, version: REPORTER_VERSION, description: 'Lets YouCoded show what Antigravity\'s sub-agents and web searches did. Only reports, and only in YouCoded chats.' }, null, 2)}\n`,
    'hooks.json': `${JSON.stringify({ youcoded: { PostToolUse: perTool, Stop: [hook] } }, null, 2)}\n`,
    // WHY `.cjs`: agy keeps the plugin in the home folder, where a package.json may make node read `.js` files as modules; `require` fails there.
    'report.cjs': REPORT_JS,
    ...(platform === 'win32' ? { 'report.cmd': REPORT_CMD } : {}),
  };
}

/**
 * What we remember. `accepted` = the person accepted the first-use notice, which names the plugin (nothing is installed before that).
 * `acceptedWithoutPlugin` = they accepted it where the notice said nothing of a plugin: chats may start, and it is no consent to one.
 * `version` = what we last installed. `removed` = the person uninstalled it, so it stays out. `paused` = WE switched it off, for an Antigravity that is too old.
 */
interface ReporterState { accepted?: boolean; acceptedWithoutPlugin?: boolean; version?: string; removed?: boolean; paused?: boolean }

interface Listed { name?: unknown; enabled?: unknown; version?: unknown }

export interface AgyReporterPluginOptions {
  resolveAgy: () => Promise<string | null>;
  /** The `.youcoded` folder (our state and the scratch copy agy installs from). */
  youcodedDir: string;
  /** The home whose `.gemini` is changed. Required, so no caller reaches the real one by forgetting it. */
  homeDir: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** Tests run a fake script through `node`: these arguments go before the real ones. Never set in the app. */
  argsPrefix?: string[];
  run?: AgyRunner;
  /** Default: this computer's (tests). */
  platform?: NodeJS.Platform;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

const COMMAND_TIMEOUT_MS = 10_000;
/** `agy update` downloads a new program (tens of MB); a slow line must not cut it off half way. */
const UPDATE_TIMEOUT_MS = 3 * 60_000;

/** True when dotted version `a` is older than `b`. */
function olderThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map((n) => Number.parseInt(n, 10) || 0));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

export class AgyReporterPlugin {
  /** WHY one answer per app run: the check starts programs, and only an app update (or the person, below) can make it needed again. */
  private checked: Promise<void> | null = null;
  /** WHY one at a time: each reads what is installed and then acts on it. */
  private turn: Promise<unknown> = Promise.resolve();
  private saving: Promise<void> = Promise.resolve();
  private readonly stateFile: string;
  /** WHY once per app run: a failed or pointless update must not run again before every chat. */
  private updateAsked = false;
  /** The version the last check read, when it was too old for the plugin (status() says so; no program is started for it). */
  private tooOldSeen: string | null = null;

  constructor(private readonly opts: AgyReporterPluginOptions) { this.stateFile = path.join(opts.youcodedDir, REPORTER_STATE_FILE); }

  /** The person accepted the first-use notice. It takes effect as the next chat starts. */
  async accept(): Promise<void> {
    await this.save(this.platformReady() ? { accepted: true } : { acceptedWithoutPlugin: true });
    this.checked = null;
  }

  /** Must the notice be accepted before a chat, and does it name the plugin here? Reads one small file; starts nothing. */
  async notice(): Promise<AgyNotice> {
    const state = await this.readState();
    const plugin = this.platformReady();
    return { needed: !state.accepted && (plugin || !state.acceptedWithoutPlugin), plugin };
  }

  async status(): Promise<AgyReporterStatus> {
    if (!this.platformReady()) return { accepted: false, installed: false, enabled: false, notHere: true };
    const accepted = !!(await this.readState()).accepted;
    try {
      const found = await this.inTurn(async () => this.find(await this.findAgy()));
      return { accepted, installed: !!found, enabled: !!found && found.enabled !== false, ...(this.tooOldSeen ? { oldAntigravity: this.tooOldSeen, ...(this.mayUpdate() ? {} : { updatesOff: true as const }) } : {}) };
    } catch { return { accepted, installed: null, enabled: null }; /* benign: the null IS the report that we could not ask */ }
  }

  /** The person asks for it: also brings back a copy they had removed or switched off. */
  async install(): Promise<AgyReporterResult> {
    if (!this.platformReady()) return { ok: false, reason: 'not-on-windows' };
    if (!(await this.readState()).accepted) return { ok: false, reason: 'not-accepted' };
    return this.acting(async () => {
      const agy = await this.findAgy();
      if (olderThan(await this.currentVersion(agy), OLDEST_AGY)) return { ok: false, reason: 'old-antigravity' };
      await this.put(agy);
      await this.must(agy, ['plugin', 'enable', REPORTER_PLUGIN]); // measured: installing over a disabled copy leaves it disabled
      return { ok: true };
    });
  }

  /** The person no longer wants it. It stays out until `install`. */
  async remove(): Promise<AgyReporterResult> {
    return this.acting(async () => {
      const agy = await this.findAgy();
      if (await this.find(agy)) await this.must(agy, ['plugin', 'uninstall', REPORTER_PLUGIN]);
      await this.save({ removed: true, paused: undefined });
      return { ok: true };
    });
  }

  /** As a chat starts. Never rejects, and never holds the chat back past `waitMs`: without the plugin the chat only shows less detail. */
  async beforeChat(waitMs = 5000): Promise<void> {
    // WHY asked every time, before the remembered answer: an acceptance given while the app runs must count at the very next chat.
    if (!this.platformReady() || !(await this.readState()).accepted) return;
    this.checked ??= this.inTurn(() => this.ensure()).catch((error) => {
      this.checked = null; // the next chat tries again
      this.opts.log?.('antigravity reporter plugin could not be installed', { error: failureKind(error) });
    });
    await atMost(this.checked, waitMs);
  }

  private async ensure(): Promise<void> {
    const agy = await this.findAgy();
    const tooOld = olderThan(await this.currentVersion(agy), OLDEST_AGY);
    const found = await this.find(agy);
    const state = await this.readForSaving();
    // We installed it and it is gone, so the person removed it; or they removed it here, whatever we had noted about a version.
    if (!found && (state.version || state.removed)) {
      if (!state.removed) await this.save({ removed: true, paused: undefined });
      return;
    }
    if (tooOld) {
      this.checked = null; // Antigravity updates itself while we run: look again at the next chat
      if (!found || found.enabled === false) return;
      await this.must(agy, ['plugin', 'disable', REPORTER_PLUGIN]);
      await this.save({ version: String(found.version ?? ''), removed: undefined, paused: true });
      return;
    }
    const current = !!found && !olderThan(String(found.version ?? ''), REPORTER_VERSION);
    const off = found?.enabled === false;
    if (found && off && !state.paused) { // the person switched it off
      await this.save({ version: String(found.version ?? ''), removed: undefined });
      return;
    }
    if (!current) await this.put(agy);
    if (off) await this.must(agy, ['plugin', 'enable', REPORTER_PLUGIN]); // we had switched it off ourselves
    await this.save({ version: current ? String(found.version ?? '') : REPORTER_VERSION, removed: undefined, paused: undefined });
  }

  private platformReady(): boolean { return (this.opts.platform ?? process.platform) !== 'win32' || INSTALL_ON_WINDOWS; }

  private async findAgy(): Promise<string> {
    if (process.env.VITEST && this.opts.homeDir === os.userInfo().homedir) throw new Error('refusing to change the real home from a test');
    const agy = await this.opts.resolveAgy();
    if (!agy) throw new Error('agy was not found');
    return agy;
  }

  /**
   * agy's version; an Antigravity too old for the plugin is first asked to update itself, with its own `agy update` (listed in `agy help`
   * as "Update CLI"; it answers "Update successful! Please restart agy." or "You are already on the latest version."), then asked again.
   * WHY: Antigravity updates itself anyway (in the background, at most every 15 minutes, on any command), so this only makes now what
   * would happen soon; the plugin then comes in the same check instead of a later chat. Chats already open keep the program they started.
   * Never where the person switched Antigravity's own updates off (AGY_CLI_DISABLE_AUTO_UPDATE, Google's troubleshooting page): that is
   * their choice. A failed update only leaves the plugin out, as before; it is logged by kind.
   */
  private async currentVersion(agy: string): Promise<string> {
    const version = await this.seen(await this.agyVersion(agy));
    if (!olderThan(version, OLDEST_AGY) || this.updateAsked || !this.mayUpdate()) return version;
    this.updateAsked = true;
    // WHY its own help first: `update` was seen only in 1.6.0's help, and this runs only on versions older than 1.5.30, which nobody here
    // has inspected. An agy that does not list it is left to its own background updater; Settings says it needs updating (oldAntigravity).
    // `--help` is Go's flag handling, which every version answers with its usage and the list of its commands.
    const help = await this.command(agy, ['--help']).catch(() => null /* benign: unknown means no update is run */);
    if (!help || !/^\s*update\s/m.test(`${help.stdout}\n${help.stderr}`)) return version;
    const updated = await this.command(agy, ['update'], UPDATE_TIMEOUT_MS).catch((error: unknown) => {
      this.opts.log?.('antigravity could not be asked to update', { error: failureKind(error) });
      return null;
    });
    if (updated && updated.code !== 0) this.opts.log?.('antigravity update did not finish', { error: failureKind(new AgyCommandError('update', updated)) });
    return this.seen(await this.agyVersion(agy));
  }

  private seen(version: string): string { this.tooOldSeen = olderThan(version, OLDEST_AGY) ? version : null; return version; }

  private mayUpdate(): boolean {
    const off = (this.opts.parentEnv ?? process.env).AGY_CLI_DISABLE_AUTO_UPDATE?.trim().toLowerCase();
    return !off || off === 'false' || off === '0';
  }

  /** WHY an unreadable version throws: not knowing must never lead to installing. */
  private async agyVersion(agy: string): Promise<string> {
    const asked = await this.must(agy, ['--version']);
    const version = /\d+\.\d+\.\d+/.exec(asked.stdout)?.[0];
    if (!version) throw new AgyCommandError('--version', asked);
    return version;
  }

  /** WHY an answer we cannot read throws: it must not look like "not there" and undo someone's choice. */
  private async find(agy: string): Promise<Listed | undefined> {
    const listed = await this.must(agy, ['plugin', 'list', '--json']);
    const plugins: unknown = JSON.parse(listed.stdout);
    if (!Array.isArray(plugins)) throw new AgyCommandError('plugin list', listed);
    return (plugins as Array<Listed | null>).find((p) => p?.name === REPORTER_PLUGIN) ?? undefined;
  }

  private async put(agy: string): Promise<void> {
    const stage = await createStage(this.opts.youcodedDir, REPORTER_PLUGIN);
    try {
      await fs.promises.mkdir(stage.dir, { recursive: true });
      for (const [name, text] of Object.entries(reporterFiles(this.opts.platform ?? process.platform))) await fs.promises.writeFile(path.join(stage.dir, name), text);
      await this.must(agy, ['plugin', 'install', stage.dir]);
    } finally { await removeStage(this.opts.youcodedDir, stage.holder); }
    await this.save({ version: REPORTER_VERSION, removed: undefined, paused: undefined });
  }

  private async acting(action: () => Promise<AgyReporterResult>): Promise<AgyReporterResult> {
    try { return await this.inTurn(action); }
    catch (error) {
      this.opts.log?.('antigravity reporter plugin could not be changed', { error: failureKind(error) });
      return { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
  }

  private inTurn<T>(action: () => Promise<T>): Promise<T> {
    const run = this.turn.then(action);
    this.turn = run.catch(() => undefined /* benign: whoever asked gets the error; the next in turn starts anyway */);
    return run;
  }

  private async must(agy: string, args: string[]): Promise<RunOutcome> {
    const done = await this.command(agy, args);
    if (done.code !== 0) throw new AgyCommandError(args.slice(0, 2).join(' '), done);
    return done;
  }

  private command(agy: string, args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<RunOutcome> {
    // WHY the home is set, not inherited: agy must change the same home this object was given.
    const env = buildAgyEnv(this.opts.parentEnv ?? process.env, { HOME: this.opts.homeDir, USERPROFILE: this.opts.homeDir });
    return (this.opts.run ?? runAgyPlugin)(agy, [...(this.opts.argsPrefix ?? []), ...args], env, this.opts.homeDir, timeoutMs);
  }

  /** A file that cannot be read for now reads as "not accepted": nothing is installed, and the notice is asked. */
  private readState(): Promise<ReporterState> { return this.readForSaving().catch(() => ({}) /* benign: reads as "not accepted", and the person is asked */); }

  /**
   * WHY only a missing or garbled file counts as empty: a save writes the whole file, so taking any other read error for "empty" would
   * forget that the person removed the plugin. Such a save fails instead, and its caller says so.
   */
  private async readForSaving(): Promise<ReporterState> {
    const text = await fs.promises.readFile(this.stateFile, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error; });
    try {
      const raw: unknown = JSON.parse(text);
      if (!isRecord(raw)) return {};
      return {
        ...(raw.accepted === true ? { accepted: true } : {}), ...(raw.acceptedWithoutPlugin === true ? { acceptedWithoutPlugin: true } : {}),
        ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
        ...(raw.removed === true ? { removed: true } : {}), ...(raw.paused === true ? { paused: true } : {}),
      };
    } catch { return {}; /* benign: no file, or not ours = never asked, never installed */ }
  }

  /** WHY only the changed parts, one save at a time: an acceptance given while a check runs must not be lost to that check's own note. */
  private save(change: Partial<ReporterState>): Promise<void> {
    const saved = this.saving.then(async () => atomicWrite(this.stateFile, JSON.stringify({ ...(await this.readForSaving()), ...change })));
    this.saving = saved.catch(() => undefined /* benign: whoever saved gets the error */);
    return saved;
  }
}
