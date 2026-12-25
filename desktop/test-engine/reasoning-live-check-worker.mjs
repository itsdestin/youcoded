#!/usr/bin/env node
// One paid reasoning-check run in its own process (the harness keeps module-level memories).
// STDIN is one JSON { apiKey, dist, run }; STDOUT is one JSON RunResult. The key comes on stdin for
// the reason in harness-eval-worker.mjs. Guard: tests/reasoning-live-check-key-leak.test.ts.
import * as path from 'path';
import { pathToFileURL } from 'url';

// belt-and-braces only: unsetenv does not rewrite /proc/<pid>/environ. The orchestrator refuses to start with the variable set.
delete process.env.OPENROUTER_API_KEY;

function fail(message) {
  console.error(`reasoning-live-check-worker: ${message}`);
  process.exit(1);
}

if (process.argv[2]) fail('the config is read from STDIN, not argv: a config on argv would put the API key in /proc/<pid>/cmdline.');
if (process.stdin.isTTY) fail('no config was piped in (stdin is a terminal).');

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
if (!raw.trim()) fail('stdin closed without a config.');
let config;
try { config = JSON.parse(raw); } catch (err) { fail(`the config on stdin is not valid JSON: ${err.message}`); }

const { apiKey, dist, run } = config;
if (!apiKey) fail('the config has no "apiKey" (a dry run sends a placeholder; a real run sends the key from --key-file).');
if (!dist || !path.isAbsolute(dist)) fail('the config needs an absolute "dist".');
if (!run?.spec) fail('the config has no "run".');

let mod;
try {
  mod = await import(pathToFileURL(path.join(dist, 'main/harness/eval/reasoning-live.js')).href);
} catch (err) {
  fail(`could not load the harness from "${dist}": ${err.message} (build it first: npm run build:main)`);
}

try {
  const result = await mod.runLiveRun(run, { apiKey, realFetch: globalThis.fetch });
  // Redact on the way out: a model could have been talked into printing the key into a tool result.
  process.stdout.write(JSON.stringify(result).split(apiKey).join('[REDACTED credential]'));
  process.exit(0);
} catch (err) {
  fail(`run could not start or finish: ${(err instanceof Error ? err.message : String(err)).split(apiKey).join('[REDACTED credential]')}`);
}
