// The small plugin YouCoded adds to Antigravity (Task 11), and keeping it installed. Antigravity runs its hooks for every tool call
// and tells YouCoded what ACP does not: which sub-agent belongs to which call, what each is doing, and what a web search found.
// It only reports. It never approves, refuses, changes or waits on a tool call, and outside a YouCoded chat it does nothing.
// Measured on agy 1.5.32: a plugin's hook commands run through `sh -c` in the plugin's own folder, with our variables set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { buildAgyEnv } from './acp-client';
import { runAgyPlugin, type AgyRunner, type RunOutcome } from './plugin-runner';
import { createStage, removeStage } from './skills-staging';

export const REPORTER_PLUGIN = 'youcoded-reporter';
/** Raise this with ANY change to the files below: an installed copy is replaced only by a newer version (agy-reporter-plugin.test.ts pins it). */
export const REPORTER_VERSION = '1.0.0';
export const REPORTER_STATE_FILE = 'agy-reporter.json';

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
var MAX_INPUT = 16 * 1024 * 1024, MAX_RESULT = 32000, MAX_ARG = 8000, MAX_ARGS = 48000;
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
function args(value) {
  var json = JSON.stringify(value || {}, function (key, v) { return typeof v === 'string' ? clip(v, MAX_ARG) : v; });
  return json.length > MAX_ARGS ? {} : JSON.parse(json);
}
// Antigravity's main agent is already visible to YouCoded; only these of its calls carry something more.
var ROOT_CALLS = { invoke_subagent: 1, search_web: 1, send_message: 1 };
function report(input) {
  var p = JSON.parse(input), call = p.toolCall;
  var root = p.rootConversationId || p.conversationId;
  if (root === p.conversationId && !(p.hookEventName === 'PostToolUse' && call && ROOT_CALLS[call.name])) return null;
  var out = { v: 1, token: token, event: p.hookEventName, root: root, conversation: p.conversationId };
  if (call) out.call = { id: call.id, name: call.name, args: args(call.args) };
  if (typeof p.result === 'string') out.result = clip(p.result, MAX_RESULT);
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
const POSIX_COMMAND = `if [ -n "$${REPORT_SOCKET_ENV}" ]; then exec 3<&0; ELECTRON_RUN_AS_NODE=1 "$${REPORT_RUNTIME_ENV}" ./report.js <&3 >/dev/null 2>&1 & fi; echo '{}'`;
// WHY a .cmd file: the quoted program path then never passes through agy's own command line, where cmd.exe can misread quotes.
const WINDOWS_COMMAND = `if defined ${REPORT_SOCKET_ENV} (.\\report.cmd) else (echo {})`;
const REPORT_CMD = ['@echo off', 'set ELECTRON_RUN_AS_NODE=1', `"%${REPORT_RUNTIME_ENV}%" "%~dp0report.js" 2>nul || echo {}`, 'exit /b 0', ''].join('\r\n');

/** Every file of the plugin for one operating system. */
export function reporterFiles(platform: NodeJS.Platform): Record<string, string> {
  const hook = { type: 'command', command: platform === 'win32' ? WINDOWS_COMMAND : POSIX_COMMAND, timeout: 3 };
  const perTool = [{ matcher: '*', hooks: [hook] }];
  return {
    'plugin.json': `${JSON.stringify({ name: REPORTER_PLUGIN, version: REPORTER_VERSION, description: 'Lets YouCoded show what Antigravity\'s sub-agents and web searches are doing. Only reports, and only in YouCoded chats.' }, null, 2)}\n`,
    'hooks.json': `${JSON.stringify({ youcoded: { PreToolUse: perTool, PostToolUse: perTool, Stop: [hook] } }, null, 2)}\n`,
    'report.js': REPORT_JS,
    ...(platform === 'win32' ? { 'report.cmd': REPORT_CMD } : {}),
  };
}

/** `version` = what we last installed. `removed` = the person uninstalled it, so it stays out. */
interface ReporterState { version: string; removed?: true }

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
  log?: (message: string, data?: Record<string, unknown>) => void;
}

const COMMAND_TIMEOUT_MS = 10_000;

/** True when dotted version `a` is older than `b`. */
function olderThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map((n) => Number.parseInt(n, 10) || 0));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

export class AgyReporterPlugin {
  /** WHY one answer per app run: the check starts a program, and nothing but an app update can make it needed again. */
  private checked: Promise<void> | null = null;
  private readonly stateFile: string;

  constructor(private readonly opts: AgyReporterPluginOptions) { this.stateFile = path.join(opts.youcodedDir, REPORTER_STATE_FILE); }

  /** As a chat starts. Never rejects, and never holds the chat back past `waitMs`: without the plugin the chat only shows less detail. */
  async beforeChat(waitMs = 5000): Promise<void> {
    this.checked ??= this.ensure().catch((error) => {
      this.checked = null; // the next chat tries again
      this.opts.log?.('antigravity reporter plugin could not be installed', { error: String(error) });
    });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.checked, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
    if (timer) clearTimeout(timer);
  }

  private async ensure(): Promise<void> {
    if (process.env.VITEST && this.opts.homeDir === os.userInfo().homedir) throw new Error('refusing to change the real home from a test');
    const agy = await this.opts.resolveAgy();
    if (!agy) throw new Error('agy was not found');
    const listed = await this.command(agy, ['plugin', 'list', '--json']);
    const plugins: unknown = listed.code === 0 ? JSON.parse(listed.stdout) : null;
    // WHY nothing is installed on an answer we cannot read: "unreadable" must not look like "not there" and undo someone's choice.
    if (!Array.isArray(plugins)) throw new Error(`agy plugin list: ${firstLine(listed)}`);
    const state = await this.readState();
    const found = (plugins as Array<{ name?: unknown; enabled?: unknown; version?: unknown } | null>).find((p) => p?.name === REPORTER_PLUGIN);
    if (!found && state) { // we installed it and it is gone: the person removed it
      if (!state.removed) await this.writeState({ ...state, removed: true });
      return;
    }
    if (found && (found.enabled === false || !olderThan(String(found.version ?? ''), REPORTER_VERSION))) {
      if (!state || state.removed) await this.writeState({ version: String(found.version ?? '') });
      return;
    }
    await this.install(agy);
    await this.writeState({ version: REPORTER_VERSION });
  }

  private async install(agy: string): Promise<void> {
    const stage = await createStage(this.opts.youcodedDir, REPORTER_PLUGIN);
    try {
      await fs.promises.mkdir(stage.dir, { recursive: true });
      for (const [name, text] of Object.entries(reporterFiles(process.platform))) await fs.promises.writeFile(path.join(stage.dir, name), text);
      const done = await this.command(agy, ['plugin', 'install', stage.dir]);
      if (done.code !== 0) throw new Error(`agy plugin install: ${firstLine(done)}`);
    } finally { await removeStage(this.opts.youcodedDir, stage.holder); }
  }

  private command(agy: string, args: string[]): Promise<RunOutcome> {
    // WHY the home is set, not inherited: agy must change the same home this object was given.
    const env = buildAgyEnv(this.opts.parentEnv ?? process.env, { HOME: this.opts.homeDir, USERPROFILE: this.opts.homeDir });
    return (this.opts.run ?? runAgyPlugin)(agy, [...(this.opts.argsPrefix ?? []), ...args], env, this.opts.homeDir, COMMAND_TIMEOUT_MS);
  }

  private async readState(): Promise<ReporterState | null> {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.stateFile, 'utf8')) as Partial<ReporterState> | null;
      return raw && typeof raw.version === 'string' ? { version: raw.version, ...(raw.removed ? { removed: true } : {}) } : null;
    } catch { return null; /* benign: no file = never installed */ }
  }

  private writeState(state: ReporterState): Promise<void> { return atomicWrite(this.stateFile, JSON.stringify(state)); }
}

const firstLine = (r: RunOutcome): string => (r.stderr || r.stdout).trim().split('\n')[0] || 'failed';
