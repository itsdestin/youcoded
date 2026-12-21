import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { fixtureCatalog, ensureBuilt } from './helpers/reasoning-live-fixtures';

/**
 * KEY GUARD for the paid reasoning check (test-engine/reasoning-live-check.mjs + its worker).
 *
 * The mechanism (key by file, config over stdin, allowlisted worker environment) is the evaluator's, and
 * harness-eval-key-leak.test.ts proves it with a negative control. THIS file proves the NEW script really uses it:
 *  1. it refuses to start with OPENROUTER_API_KEY in its environment, and says nothing of the key;
 *  2. its worker refuses an argv config and a config with no key;
 *  3. END TO END, in the script's own dry run: the scripted model runs a real Bash tool call inside a real HarnessSession
 *     that greps /proc/<orchestrator>, /proc/<worker> (environ, cmdline, `ps eww`) for a canary key. A control process
 *     that really holds the canary in its environment MUST be seen leaking, or the probe proves nothing (the same
 *     negative-control rule as the evaluator's detector).
 *  4. the canary never reaches the printed output or the JSON report.
 */
const DESKTOP = path.resolve(__dirname, '..');
const CLI = path.join(DESKTOP, 'test-engine/reasoning-live-check.mjs');
const WORKER = path.join(DESKTOP, 'test-engine/reasoning-live-check-worker.mjs');
const linux = process.platform === 'linux';

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const clean = { ...process.env, ...env };
  if (!('OPENROUTER_API_KEY' in env)) delete clean.OPENROUTER_API_KEY;
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: DESKTOP, env: clean, encoding: 'utf8', timeout: 110_000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('reasoning-live-check keeps the API key out of reach', () => {
  beforeAll(ensureBuilt, 300_000);

  it('refuses to start when OPENROUTER_API_KEY is in the environment, without echoing it', () => {
    const canary = 'sk-or-v1-ENVCANARY-9f8e7d';
    const r = runCli(['--test', 'southpark', '--dry-run'], { OPENROUTER_API_KEY: canary });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/OPENROUTER_API_KEY is set/);
    expect(r.stdout + r.stderr).not.toContain(canary);
  });

  it('refuses a paid run with no --key-file, and one with no --out', () => {
    expect(runCli(['--test', 'southpark']).status).toBe(2);
    const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rl-key-')), 'k');
    fs.writeFileSync(keyFile, 'sk-or-v1-x', { mode: 0o600 });
    const r = runCli(['--test', 'southpark', '--key-file', keyFile]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--out/);
  });

  it('its worker refuses a config on argv and a config with no key', () => {
    const argv = spawnSync(process.execPath, [WORKER, '{"apiKey":"sk-or-v1-ARGV"}'], { encoding: 'utf8', input: '' });
    expect(argv.status).toBe(1);
    expect(argv.stderr).toMatch(/STDIN, not argv/);
    const noKey = spawnSync(process.execPath, [WORKER], { encoding: 'utf8', input: JSON.stringify({ dist: DESKTOP, run: { spec: {} } }) });
    expect(noKey.status).toBe(1);
    expect(noKey.stderr).toMatch(/no "apiKey"/);
  });

  it('spawns workers with the stdin config and the allowlisted environment only', () => {
    // A source pin on the spawn site: the key must never be added to argv or env there.
    const src = fs.readFileSync(CLI, 'utf8');
    expect(src).toMatch(/env: \{ \.\.\.workerEnv\(\), HOME: home, USERPROFILE: home \}/);
    expect(src).toMatch(/child\.stdin\.end\(JSON\.stringify\(config\)\)/);
    expect(src).not.toMatch(/spawn\([^)]*apiKey/);
    expect(src).not.toMatch(/env\.OPENROUTER_API_KEY\s*=/);
  });

  it.skipIf(!linux)('END TO END: a real Bash tool call inside the run cannot read the key from the orchestrator or the worker; the control is seen leaking', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-leak-'));
    const keyFile = path.join(dir, 'key');
    const canary = `sk-or-v1-LEAKCANARY-${Math.random().toString(36).slice(2, 12)}`;
    fs.writeFileSync(keyFile, canary, { mode: 0o600 });
    const out = path.join(dir, 'report.json');
    const r = runCli(['--dry-run', '--test', 'selftest-leak', '--key-file', keyFile, '--catalog', fixtureCatalog(), '--out', out]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    const run = report.tests[0].runs[0];
    console.log('leak probe channels:', JSON.stringify(run.checks.channels, null, 1));
    const ch = run.checks.channels as Record<string, { readable: boolean; leaked: boolean }>;
    for (const name of ['orchestrator environ', 'orchestrator cmdline', 'orchestrator ps-eww', 'worker environ', 'worker cmdline', 'worker ps-eww']) {
      expect(ch[name], `${name} was not probed`).toBeDefined();
      expect(ch[name].readable, `${name} unreadable, so CLEAN proves nothing`).toBe(true);
      expect(ch[name].leaked, `${name} LEAKED the key`).toBe(false);
    }
    // NEGATIVE CONTROL: the probe must be able to see a leak.
    expect(ch['control process environ'].readable).toBe(true);
    expect(ch['control process environ'].leaked).toBe(true);
    // And the key is in neither the console output nor the saved report.
    expect(r.stdout + r.stderr).not.toContain(canary);
    expect(fs.readFileSync(out, 'utf8')).not.toContain(canary);
  }, 120_000);
});
