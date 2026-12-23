// Shared by the probes that record Claude Code's screen. Isolation contract: fresh temp HOME and
// CLAUDE_CONFIG_DIR; every CLAUDE* variable and ANTHROPIC_API_KEY stripped; only the ACCESS token is
// copied, so a probe can never rotate it and sign the real install out.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function stripAnsi(s) {
  return String(s)
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b./g, '');
}

/** The `claude` on PATH (or `explicit`, e.g. a freshly npm-installed latest). */
export function resolveClaude(explicit) {
  if (typeof explicit === 'string' && explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`claude not found at ${explicit}`);
    return explicit;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const full = path.join(dir, 'claude');
    if (fs.existsSync(full)) return full;
  }
  throw new Error('claude not found on PATH');
}

/** The environment with every CLAUDE* / CLAUDECODE variable and the API key removed. */
export function cleanEnv(src = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(src)) {
    // WHY the control prefix: pty-worker.js no longer removes it, and the outer session's control address/token must not reach the test claude.
    if (/^CLAUDE/.test(k) || /^YOUCODED_CC_CONTROL_/i.test(k) || k === 'ANTHROPIC_API_KEY') continue;
    env[k] = v;
  }
  return env;
}

/** "2.1.281" — the version the given binary reports. */
export function ccVersionOf(claudeBin) {
  return execFileSync(claudeBin, ['--version'], { encoding: 'utf8', env: cleanEnv(process.env) })
    .trim().split(/\s+/)[0];
}

/** A fresh temp root with `home/.claude` and `project` directories. */
export function makeIsolatedRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.claude');
  const project = path.join(root, 'project');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  return { root, home, configDir, project };
}

/** The env a probe spawns claude with: cleaned, and pointed at the temp home. */
export function isolatedEnv({ home, configDir }) {
  return { ...cleanEnv(process.env), HOME: home, CLAUDE_CONFIG_DIR: configDir, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
}

/** Copies the access token only; exits 3 when it expires within 20 minutes. */
export function copyAccessTokenOnly(configDir) {
  const realCreds = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8'));
  const oauth = realCreds.claudeAiOauth || {};
  const minutesLeft = (oauth.expiresAt - Date.now()) / 60000;
  if (!oauth.accessToken || !(minutesLeft > 20)) {
    console.error(`refusing: copied access token has ${Number.isFinite(minutesLeft) ? minutesLeft.toFixed(0) : '?'} min left (need > 20)`);
    process.exit(3);
  }
  // Access token only — no refreshToken, so this copy can never rotate it.
  fs.writeFileSync(path.join(configDir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: {
      accessToken: oauth.accessToken,
      expiresAt: oauth.expiresAt,
      scopes: oauth.scopes,
      subscriptionType: oauth.subscriptionType,
      rateLimitTier: oauth.rateLimitTier,
    },
  }), { mode: 0o600 });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Claude Code's background work can outlive it and make removal throw: retry, then warn, never fail.
export async function removeTempTree(dir, { attempts = 10, delayMs = 500 } = {}) {
  for (let i = 1; i <= attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      return true;
    } catch (err) {
      if (i === attempts) {
        console.warn(`warning: could not remove temp folder ${dir} (${err.code || err.message}); leaving it`);
        return false;
      }
      await sleep(delayMs);
    }
  }
  return false;
}

// Shared by check-startup-drift.mjs and check-popup-drift.mjs.
/** npm's latest Claude Code, installed into a temp dir (postinstall run explicitly:
 *  npm 11+ blocks install scripts by default). Returns the binary path. */
export function installLatest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-latest-'));
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefix', dir, '@anthropic-ai/claude-code@latest'], { stdio: 'inherit' });
  const pkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  const bin = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'claude.cmd' : 'claude');
  try { execFileSync(bin, ['--version'], { stdio: 'ignore' }); } catch {
    execFileSync(process.execPath, [path.join(pkg, 'install.cjs')], { stdio: 'inherit' });
  }
  return { bin, dir };
}

