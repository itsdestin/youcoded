#!/usr/bin/env node
// Runs exactly ONE run of the paid reasoning check, in its own process (one process per run keeps the arms apart:
// the harness keeps a few module-level memories, e.g. routes that refused replayed thinking).
//
//   echo '<json config>' | node test-engine/reasoning-live-check-worker.mjs
//
// Config (ONE JSON object on STDIN, never argv, never the environment): { apiKey, dist, run }, where `run` is the
// RunConfig of src/main/harness/eval/reasoning-live.ts. STDOUT is exactly one JSON line (the RunResult); everything
// else goes to stderr.
//
// WHY the key arrives on stdin: the model under test drives a Bash tool whose children are descendants of this
// process and can read /proc/<pid>/environ and cmdline of every ancestor. A pipe has no /proc mirror. This is the
// same mechanism as harness-eval-worker.mjs (see its header for the four rounds of measurement behind it); guard:
// tests/reasoning-live-check-key-leak.test.ts probes both this worker and the orchestrator from inside a real Bash tool call.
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
