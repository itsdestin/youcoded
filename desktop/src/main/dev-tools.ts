// Pure logic + IPC handler bodies for the Settings → Development feature.

import type { DevIssueKind, SessionInfo } from '../shared/types';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import * as https from 'https';
import { app } from 'electron';
import { getShell } from './harness/tools/bash';
import { hostOs } from './headless/host-bridge';
import { backendDeviceNoun } from './device-noun';

const GH_TOKEN_RE = /gh[opsu]_[A-Za-z0-9]{20,}/g;
const ANTHROPIC_KEY_RE = /sk-ant-[A-Za-z0-9_-]{20,}/g;
// Reports are posted publicly. Prefix + long body keeps false positives unlikely. Order
// matters: the specific shapes run before the generic `sk-` one.
const SECRET_SHAPES: Array<[RegExp, string]> = [
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED-GH-TOKEN]'],
  [/sk-or-[A-Za-z0-9_-]{16,}/g, '[REDACTED-OPENROUTER-KEY]'],
  [/sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED-API-KEY]'],
  [/AIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]'],
  [/xox[abprsoe]-[A-Za-z0-9-]{10,}/g, '[REDACTED-SLACK-TOKEN]'],
  [/xapp-[A-Za-z0-9-]{10,}/g, '[REDACTED-SLACK-TOKEN]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED-AWS-KEY]'],
  [/access-(?:sandbox|development|production)-[0-9a-fA-F-]{20,}/g, '[REDACTED-PLAID-TOKEN]'],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED-JWT]'],
  [/(Bearer\s+)[A-Za-z0-9._~+\/=-]{16,}/gi, '$1[REDACTED-TOKEN]'],
];

// On Windows a bare command name may not be on Electron's PATH, and Node spawns a `.cmd`/`.bat`
// (npm-installed `claude`) only with `shell: true`, else `spawn EINVAL`. With a shell,
// pass static args only. Mirrors `runCommand` in prerequisite-installer.ts.
let whichSync: ((cmd: string) => string) | null = null;
try { whichSync = require('which').sync; } catch { /* optional dep — fall back to bare name */ }

function resolveCmd(cmd: string): { command: string; shell: boolean } {
  let command = cmd;
  if (whichSync && !path.isAbsolute(cmd)) {
    try { command = whichSync(cmd); } catch { /* not on PATH — keep bare name so spawn errors cleanly */ }
  }
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  return { command, shell };
}

/**
 * High-confidence redaction only, since a false positive erodes trust; the editable
 * preview is the final safety net.
 */
export function redactLog(text: string, homeDir: string): string {
  let out = text;
  if (homeDir) {
    // Escape regex metachars so backslashes in Windows paths work.
    const escaped = homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'g'), '~');
  }
  // Windows paths also appear in logs with forward slashes.
  if (homeDir && homeDir.includes('\\')) {
    const fwd = homeDir.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(fwd, 'gi'), '~');
  }
  out = out.replace(GH_TOKEN_RE, '[REDACTED-GH-TOKEN]');
  out = out.replace(ANTHROPIC_KEY_RE, '[REDACTED-ANTHROPIC-KEY]');
  for (const [re, label] of SECRET_SHAPES) out = out.replace(re, label);
  return out;
}

export interface BuildIssueBodyArgs {
  kind: DevIssueKind;
  summary: string;
  description: string;
  log: string;
  version: string;
  platform: 'desktop' | 'android' | 'ios';
  os: string;
}

/** The issue body. `log` ships as passed: the renderer must preview it for editing. */
export function buildIssueBody(args: BuildIssueBodyArgs): string {
  const header = [
    args.summary.trim(),
    '',
    '---',
    '**User description:**',
    args.description.trim(),
    '',
    `**Environment:** YouCoded v${args.version} · ${args.platform} · ${args.os}`,
  ].join('\n');

  if (args.kind === 'feature') return header;

  return [
    header,
    '',
    '**Logs:**',
    '<details><summary>desktop.log</summary>',
    '',
    '```',
    args.log,
    '```',
    '',
    '</details>',
  ].join('\n');
}

const URL_CAP_BYTES = 7500; // leave headroom under GitHub's ~8KB practical cap
const REPO_ISSUES_BASE = 'https://github.com/itsdestin/youcoded/issues/new';

export interface BuildPrefillUrlArgs {
  title: string;
  body: string;
  label: 'bug' | 'enhancement';
}

/** Prefilled "new issue" URL. Over the cap, the body is cut and marked `[truncated]`. */
export function buildPrefillUrl(args: BuildPrefillUrlArgs): string {
  const build = (body: string) => {
    const params = new URLSearchParams({
      title: args.title,
      body,
      labels: args.label,
    });
    return `${REPO_ISSUES_BASE}?${params.toString()}`;
  };

  let url = build(args.body);
  if (url.length <= URL_CAP_BYTES) return url;

  let body = args.body;
  while (url.length > URL_CAP_BYTES && body.length > 100) {
    body = body.slice(0, Math.floor(body.length * 0.8));
    url = build(`${body}\n\n[truncated]`);
  }

  // A very long title can still exceed the cap.
  if (url.length > URL_CAP_BYTES) {
    const safeTitle = args.title.length > 200
      ? `${args.title.slice(0, 200)}…`
      : args.title;
    const params = new URLSearchParams({
      title: safeTitle,
      body: '[body omitted — title was too long to fit URL cap]\n\n[truncated]',
      labels: args.label,
    });
    url = `${REPO_ISSUES_BASE}?${params.toString()}`;
  }

  return url;
}

// ---------------------------------------------------------------------------
// gatherDiagnostics — environment snapshot for bug reports
// ---------------------------------------------------------------------------
// Probes are best-effort and timeout-bounded. Output is plain text so the user can
// review it before submitting.

interface DiagProbe {
  ok: boolean;
  text: string;        // one-line summary suitable for a markdown bullet
}

const PROBE_TIMEOUT_MS = 5_000;

function execProbe(cmd: string, args: string[]): Promise<DiagProbe> {
  const { command, shell } = resolveCmd(cmd);
  return new Promise((resolve) => {
    execFile(command, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024, shell }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || '').split('\n')[0].trim();
        // Redact BEFORE cutting: a token split by the cut is too short for the final scrub.
        resolve({ ok: false, text: `${cmd}: not found / failed (${redactLog(msg, os.homedir()).slice(0, 120)})` });
      } else {
        resolve({ ok: true, text: String(stdout).split('\n')[0].trim() });
      }
    });
  });
}

async function probeFsStat(absPath: string): Promise<DiagProbe> {
  try {
    const st = await fs.promises.stat(absPath);
    const mode = (st.mode & 0o777).toString(8).padStart(3, '0');
    const owner = process.getuid ? (process.getuid() === st.uid ? 'owned by current user' : `uid=${st.uid} (CURRENT USER IS ${process.getuid()})`) : 'n/a (windows)';
    return { ok: true, text: `exists, mode=0${mode}, ${owner}` };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { ok: false, text: 'does not exist' };
    return { ok: false, text: `stat failed: ${String(err?.message || err).slice(0, 120)}` };
  }
}

async function probeMarketplaceCache(home: string): Promise<DiagProbe> {
  const cacheDir = path.join(home, '.claude', 'youcoded-marketplace-cache', 'wecoded-marketplace');
  try {
    if (!fs.existsSync(cacheDir)) return { ok: false, text: 'not yet cloned' };
    const stampFile = path.join(cacheDir, '.youcoded-last-pull');
    let stamp = 'unknown';
    try {
      const ms = parseInt(await fs.promises.readFile(stampFile, 'utf8'), 10);
      if (!Number.isNaN(ms)) stamp = new Date(ms).toISOString();
    } catch { /* no stamp file */ }
    const gitDir = path.join(cacheDir, '.git');
    const corrupt = !fs.existsSync(gitDir);
    return {
      ok: !corrupt,
      text: corrupt ? `present but .git missing (corrupt — needs reclone)` : `cloned, last pull ${stamp}`,
    };
  } catch (err: any) {
    return { ok: false, text: `probe failed: ${String(err?.message || err).slice(0, 120)}` };
  }
}

function probeNetwork(url: string): Promise<DiagProbe> {
  return new Promise((resolve) => {
    const req = https.request(url, { method: 'HEAD', timeout: PROBE_TIMEOUT_MS }, (res) => {
      resolve({ ok: (res.statusCode ?? 0) < 400, text: `${url} → HTTP ${res.statusCode}` });
      res.resume();
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (err) => {
      resolve({ ok: false, text: `${url} → ${String(err.message).slice(0, 120)}` });
    });
    req.end();
  });
}

interface DiagSnapshot {
  timestamp: string;
  appVersion: string;
  platform: string;     // process.platform
  arch: string;         // process.arch
  osRelease: string;    // os.release()
  nodeVersion: string;  // process.version
  electronVersion: string;
  probes: Record<string, DiagProbe>;
}

export function formatDiagnosticsBlock(snap: DiagSnapshot): string {
  const lines: string[] = [
    '=== YouCoded Diagnostics ===',
    `Timestamp: ${snap.timestamp}`,
    `App version: ${snap.appVersion}`,
    `Platform: ${snap.platform} ${snap.arch} (release ${snap.osRelease})`,
    `Node: ${snap.nodeVersion}, Electron: ${snap.electronVersion}`,
    '',
  ];
  for (const [key, probe] of Object.entries(snap.probes)) {
    const marker = probe.ok ? '  ✓' : '  ✗';
    lines.push(`${marker} ${key}: ${probe.text}`);
  }
  lines.push('=== End Diagnostics ===');
  return lines.join('\n');
}

/** Probes the usual causes of failed plugin installs; the result is redacted. */
export async function gatherDiagnostics(): Promise<string> {
  const home = os.homedir();
  const [git, claude, claudeAuth, claudeDir, pluginCache, integrationsFile, marketplaceCache, networkRaw, networkGit] =
    await Promise.all([
      execProbe('git', ['--version']),
      execProbe('claude', ['--version']),
      execProbe('claude', ['auth', 'status']),
      probeFsStat(path.join(home, '.claude')),
      probeFsStat(path.join(home, '.claude', 'plugins', 'installed_plugins.json')),
      probeFsStat(path.join(home, '.claude', 'integrations.json')),
      probeMarketplaceCache(home),
      probeNetwork('https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/master/integrations/index.json'),
      probeNetwork('https://github.com/itsdestin/wecoded-marketplace.git/info/refs?service=git-upload-pack'),
    ]);

  const snap: DiagSnapshot = {
    timestamp: new Date().toISOString(),
    appVersion: (() => { try { return app.getVersion(); } catch { return 'unknown'; } })(),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    nodeVersion: process.version,
    electronVersion: process.versions.electron || 'n/a',
    probes: {
      'git': git,
      // A silent PowerShell fallback (no Git Bash) degrades every native session.
      'harness shell': (() => {
        try {
          const s = getShell();
          return { ok: s.label.startsWith('bash'), text: `${s.label} (${s.cmd})` };
        } catch (err: any) {
          return { ok: false, text: `detection failed: ${err?.message ?? String(err)}` };
        }
      })(),
      'claude': claude,
      'claude auth': claudeAuth,
      '~/.claude': claudeDir,
      '~/.claude/plugins/installed_plugins.json': pluginCache,
      '~/.claude/integrations.json': integrationsFile,
      'marketplace cache': marketplaceCache,
      'network: raw.githubusercontent.com': networkRaw,
      'network: github.com (git protocol)': networkGit,
    },
  };

  return redactLog(formatDiagnosticsBlock(snap), home);
}

/** Redacted last N lines of ~/.claude/desktop.log; '' if there is no log yet. */
export async function readLogTail(maxLines: number): Promise<string> {
  const home = os.homedir();
  const logPath = path.join(home, '.claude', 'desktop.log');
  let raw: string;
  try {
    raw = await fs.promises.readFile(logPath, 'utf8') as string;
  } catch (err: any) {
    if (err?.code === 'ENOENT') return '';
    throw err;
  }
  const lines = raw.split('\n');
  const tail = lines.slice(-maxLines).join('\n');
  return redactLog(tail, home);
}

// ---------------------------------------------------------------------------
// summarizeIssue (shells out to claude -p)
// ---------------------------------------------------------------------------

export interface SummarizeArgs {
  kind: DevIssueKind;
  description: string;
  log?: string;
}

export interface SummaryResult {
  title: string;
  summary: string;
  flagged_strings: string[];
  /** False: the fields are the user's own words, and the caller MUST say so. */
  assisted?: boolean;
  /** Why it did not run. Only ever the reason we actually have. */
  unavailable?: string;
}

/**
 * Ask `claude -p` to summarise a report. The prompt goes via stdin (Windows escaping and the
 * ~32KB arg cap). Any failure returns the user's own text with `assisted: false`; no Claude Code
 * CLI is a normal state.
 */
export async function summarizeIssue(args: SummarizeArgs): Promise<SummaryResult> {
  const prompt = buildSummarizerPrompt(args);
  try {
    const { command, shell } = resolveCmd('claude');
    const stdout: string = await new Promise((resolve, reject) => {
      const child = spawn(command, ['-p'], { timeout: 30_000, shell });
      let out = '';
      let err = '';
      child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
      child.stderr.on('data', (b: Buffer) => { err += b.toString(); });
      child.on('error', reject);
      child.on('close', (code: number | null) => {
        if (code === 0) resolve(out);
        else reject(new Error(`claude -p exited with code ${code}: ${err.slice(0, 500)}`));
      });
      // If claude dies before reading, stdin emits EPIPE; unhandled, it kills the app.
      child.stdin.on('error', reject);
      child.stdin.write(prompt);
      child.stdin.end();
    });
    // parseSummary sets `assisted` itself: an unparseable reply must stay false.
    return parseSummary(stdout, args.description);
  } catch (e: any) {
    return {
      ...fallbackSummary(args.description),
      assisted: false,
      // Say which thing was not there. Never a guessed cause.
      unavailable: String(e?.message || e).includes('ENOENT')
        ? `No assistant is set up on this ${backendDeviceNoun()} to rewrite it.`
        : `The assistant could not be reached: ${String(e?.message || e).slice(0, 200)}`,
    };
  }
}

function buildSummarizerPrompt(args: SummarizeArgs): string {
  const intro =
    args.kind === 'bug'
      ? 'You are summarizing a bug report from a YouCoded user for a GitHub issue.'
      : 'You are summarizing a feature request from a YouCoded user for a GitHub issue.';
  const logBlock =
    args.kind === 'bug' && args.log
      ? `\n\nThe last lines of their app log are:\n\`\`\`\n${args.log}\n\`\`\``
      : '';
  return [
    intro,
    `\n\nThe user wrote:\n«${args.description}»`,
    logBlock,
    '\n\nProduce a JSON object with fields:',
    '  - title: a one-line GitHub-issue title (≤80 chars)',
    "  - summary: a one-paragraph summary that captures the user's intent",
    '  - flagged_strings: an array of strings from the log that look sensitive (paths, IDs, possible secrets)',
    '\n\nRespond with JSON only — no prose, no markdown fences.',
  ].join('');
}

function parseSummary(stdout: string, fallbackText: string): SummaryResult {
  // Be lenient: strip ``` fences if the model added them anyway.
  const cleaned = stdout.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return {
      title: String(parsed.title || fallbackText.slice(0, 80)),
      summary: String(parsed.summary || fallbackText),
      flagged_strings: Array.isArray(parsed.flagged_strings)
        ? parsed.flagged_strings.map(String)
        : [],
      assisted: true,
    };
  } catch {
    return {
      ...fallbackSummary(fallbackText),
      unavailable: 'The assistant replied with something this screen could not read, so your wording is unchanged.',
    };
  }
}

function fallbackSummary(description: string): SummaryResult {
  return {
    title: description.slice(0, 80),
    summary: description,
    flagged_strings: [],
    assisted: false,
  };
}

// ---------------------------------------------------------------------------
// submitIssue (GitHub REST, URL fallback)
// ---------------------------------------------------------------------------

export interface SubmitArgs {
  kind: 'bug' | 'feature';
  title: string;
  /** Optional: a ticket can be sent without AI help. */
  summary?: string;
  description: string;
  log?: string;   // optional; bug-only
  label: 'bug' | 'enhancement';
  /** For attachments: create nothing, return the prefilled URL, so the ticket is not
   *  filed before the user attaches files in the browser. */
  browserOnly?: boolean;
}

/**
 * Three outcomes, so a failure is never shown as a normal one: sent; needsBrowser (no
 * credential, not an error; `truncated` = the URL dropped part of the body, disclose it);
 * or a real failure with the reason given.
 */
export type SubmitResult =
  | { ok: true; url: string }
  | { ok: false; needsBrowser: true; fallbackUrl: string; truncated: boolean }
  | { ok: false; error: string; fallbackUrl: string };

/**
 * Submit via github-client (REST, app or gh token), else a prefilled browser URL. The body
 * is built here so the environment line has the real app version and OS.
 */
export async function submitIssue(args: SubmitArgs): Promise<SubmitResult> {
  const body = buildIssueBody({
    kind: args.kind,
    summary: args.summary ?? '',
    description: args.description,
    log: args.log ?? '',
    version: app.getVersion(),
    // Asked, not fixed: phones run this backend too.
    platform: hostOs() ?? 'desktop',
    os: `${os.platform()} ${os.release()}`,
  });
  const fallbackUrl = buildPrefillUrl({ title: args.title, body, label: args.label });
  // buildPrefillUrl marks what it cut; report it so the screen can say so.
  const truncated = fallbackUrl.includes('%5Btruncated%5D') || fallbackUrl.includes('[truncated]');

  if (args.browserOnly) return { ok: false, needsBrowser: true, fallbackUrl, truncated };

  let client: Awaited<ReturnType<typeof import('./github-client')['getGithubClient']>> | null = null;
  try {
    const mod = await import('./github-client');
    client = mod.getGithubClient();
  } catch (e: any) {
    return { ok: false, error: `Could not load the GitHub connection: ${String(e?.message || e)}`, fallbackUrl };
  }

  const token = client ? await client.getToken().catch(() => null) : null;
  // Not an error: nobody is signed in, so the ticket is finished in the browser.
  if (!client || !token) return { ok: false, needsBrowser: true, fallbackUrl, truncated };

  try {
    // These labels must already exist on itsdestin/youcoded.
    const res = await client.api('POST', '/repos/itsdestin/youcoded/issues', {
      title: args.title,
      body,
      labels: [args.label, 'youcoded-app:reported'],
    });
    if (res.status === 201 && res.json?.html_url) {
      return { ok: true, url: String(res.json.html_url) };
    }
    // A rejected or expired token means the same to the user as none: finish in the browser.
    if (res.status === 401 || res.status === 403) {
      return { ok: false, needsBrowser: true, fallbackUrl, truncated };
    }
    // Say what GitHub said; never guess why.
    const detail = String(res.json?.message || '').trim();
    return {
      ok: false,
      error: detail
        ? `GitHub did not create the ticket (${res.status}): ${detail}`
        : `GitHub did not create the ticket (${res.status}).`,
      fallbackUrl,
    };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e), fallbackUrl };
  }
}

const WORKSPACE_REPO = 'https://github.com/itsdestin/youcoded-dev';

function runStreamed(
  cmd: string,
  args: string[],
  onProgress: (line: string) => void,
  opts: { cwd?: string } = {},
): Promise<void> {
  const { command, shell } = resolveCmd(cmd);
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd: opts.cwd, env: process.env, shell });
    proc.stdout?.on('data', (b) => splitLines(b.toString()).forEach(onProgress));
    proc.stderr?.on('data', (b) => splitLines(b.toString()).forEach(onProgress));
    proc.on('error', reject);
    // 'close' fires after stdio is fully drained; 'exit' can fire while
    // buffers still have data, silently dropping the last lines of progress.
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

function splitLines(s: string): string[] {
  return s.split(/\r?\n/).filter((l) => l.length > 0);
}

// --- dev:open-session-in logic ---

/** A minimal interface: importing SessionManager pulls in Electron. */
export interface CreateSessionDeps {
  defaultsPrefPath: string;
  sessionManager: {
    createSession(opts: {
      name: string;
      cwd: string;
      skipPermissions: boolean;
      model?: string;
      initialInput?: string;
    }): SessionInfo;
  };
  homedir: () => string;
}

const DEV_SESSION_DEFAULTS = { skipPermissions: false, model: 'sonnet' };

/** A Development session in `cwd`, with the user's saved skipPermissions and model. */
export function openDevSessionIn(
  args: { cwd: string; initialInput?: string },
  deps: CreateSessionDeps,
): SessionInfo {
  let saved: Record<string, any> = {};
  try {
    saved = JSON.parse(fs.readFileSync(deps.defaultsPrefPath, 'utf-8'));
  } catch {
    // File absent or unreadable — fall back to DEV_SESSION_DEFAULTS below.
  }
  const merged = { ...DEV_SESSION_DEFAULTS, ...saved };
  const skipPermissions = merged.skipPermissions === true;
  const model = typeof merged.model === 'string' ? merged.model : undefined;
  return deps.sessionManager.createSession({
    name: 'Development',
    cwd: args.cwd ?? deps.homedir(),
    skipPermissions,
    model,
    initialInput: args.initialInput,
  });
}

// --- Managed development workspace ------------------------------------------
// Setup makes its own copy and never writes into a folder it did not create.
// It must stay outside ~/YouCoded/Projects: everything there is synced, and this is ~1GB.
// State lives in main so closing the dialog cannot cancel setup.

export type WorkspaceSetupStatus = {
  state: 'idle' | 'running' | 'ready' | 'failed';
  path?: string;
  error?: string;
};

let setupStatusState: WorkspaceSetupStatus = { state: 'idle' };
let setupInFlight: Promise<{ ok: true; path: string } | { ok: false; error: string }> | null = null;

export async function workspaceSetupStatus(): Promise<WorkspaceSetupStatus> {
  // Memory is lost on restart; a finished copy on disk is ready, or it is downloaded again.
  if (setupStatusState.state !== 'idle') return setupStatusState;
  const found = await findManagedWorkspace();
  return found ? { state: 'ready', path: found } : setupStatusState;
}

const WORKSPACE_BASE = 'youcoded-workspace';
const workspaceRoot = () => path.join(os.homedir(), 'YouCoded', 'Development');
const workspaceCandidate = (root: string, n: number) => path.join(root, n === 0 ? WORKSPACE_BASE : `${WORKSPACE_BASE}-${n + 1}`);

/**
 * A FINISHED copy has .git, setup.sh and every repository in its own
 * scripts/workspace-repos.json: a half-made copy is missing one. No marker file, since older
 * copies have none and would be downloaded again.
 */
async function isFinishedWorkspace(dir: string): Promise<boolean> {
  try {
    await Promise.all(['.git', 'setup.sh'].map(p => fs.promises.access(path.join(dir, p))));
    const inventory = JSON.parse(await fs.promises.readFile(path.join(dir, 'scripts', 'workspace-repos.json'), 'utf8')) as Record<string, unknown>;
    const repos = Object.keys(inventory).filter(name => name !== 'workspace');
    if (repos.length === 0 || !repos.includes('youcoded')) return false;
    await Promise.all(repos.map(name => fs.promises.access(path.join(dir, name, '.git'))));
    await fs.promises.access(path.join(dir, 'youcoded', 'desktop', 'package.json'));
    return true;
  } catch { return false; }
}

/** The first finished copy in setup's naming order, or null. Read-only. */
async function findManagedWorkspace(root: string = workspaceRoot()): Promise<string | null> {
  for (let n = 0; n < 100; n++) {
    const candidate = workspaceCandidate(root, n);
    if (await isFinishedWorkspace(candidate)) return candidate;
  }
  return null;
}

/** The screen clears an acknowledged outcome, or a stale failure or 'ready' would stick. */
export function clearWorkspaceSetupStatus(): void {
  if (setupInFlight) return;   // never lose sight of a run still going
  setupStatusState = { state: 'idle' };
}

/** A folder under ~/YouCoded/Development that does not exist yet. Never reuses one. */
function freeWorkspacePath(): string {
  const root = workspaceRoot();
  for (let n = 0; n < 100; n++) {
    const candidate = workspaceCandidate(root, n);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Too many development workspaces already exist in YouCoded/Development.');
}

export function setupManagedWorkspace(
  registerFolder: (absPath: string) => void,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  // A second press joins the first run.
  if (setupInFlight) return setupInFlight;
  setupInFlight = (async () => {
    setupStatusState = { state: 'running' };
    let target = '';
    // An exit code says nothing; keep the output tail to show the user.
    const output: string[] = [];
    const keep = (line: string) => { output.push(line); if (output.length > 40) output.shift(); };
    const withOutput = (e: unknown) => {
      const base = String((e as { message?: unknown })?.message ?? e);
      const tail = output.filter(l => l.trim()).slice(-3).join(' ').trim();
      return tail ? `${base} — ${tail}` : base;
    };
    try {
      // Reuse a finished copy. Not registered again: the user may have removed it on purpose.
      const existing = await findManagedWorkspace();
      if (existing) {
        setupStatusState = { state: 'ready', path: existing };
        return { ok: true as const, path: existing };
      }
      target = freeWorkspacePath();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await runStreamed('git', ['clone', '--depth', '50', WORKSPACE_REPO, target], keep);
      await runStreamed('bash', ['setup.sh'], keep, { cwd: target });
      registerFolder(target);
      setupStatusState = { state: 'ready', path: target };
      return { ok: true as const, path: target };
    } catch (e: unknown) {
      const error = withOutput(e);
      // Remove the partial tree (the screen says nothing was left behind). Only ever
      // the folder THIS run created.
      if (target) {
        try { fs.rmSync(target, { recursive: true, force: true }); }
        catch { /* a tree we cannot remove is not worth failing the report over */ }
      }
      setupStatusState = { state: 'failed', error };
      return { ok: false as const, error };
    } finally {
      setupInFlight = null;
    }
  })();
  return setupInFlight;
}
