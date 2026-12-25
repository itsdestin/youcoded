#!/usr/bin/env node
// Runs ONE eval cell against a named dist/ in its own process: two builds cannot share one. Graders
// load from the orchestrator's checkout (src/main/harness/eval/paths.ts).
//   echo '<json config>' | node test-engine/harness-eval-worker.mjs
// STDOUT is exactly one JSON line, { cellId, run, error? }; everything else goes to stderr, or a paid
// run's result will not parse.
import * as path from 'path';
import { pathToFileURL } from 'url';

// The key arrives on STDIN. The model's Bash tool spawns descendants that can read this process's
// argv and environment (`delete process.env.X` does not rewrite /proc/<pid>/environ), and what they
// print is saved in the transcript. The orchestrator must likewise never hold it in its environment.
delete process.env.OPENROUTER_API_KEY;

function fail(message) {
  console.error(`harness-eval-worker: ${message}`);
  process.exit(1);
}

// Refuse an argv config: it would put the key in /proc/<pid>/cmdline.
if (process.argv[2]) {
  fail('the config is read from STDIN, not argv — a config on argv puts the API key into /proc/<pid>/cmdline, where the model\'s own Bash tool (a descendant of this process) can read it. Pipe the JSON in instead.');
}

if (process.stdin.isTTY) {
  fail('no config was piped in (stdin is a terminal). Usage: echo \'<json config>\' | node test-engine/harness-eval-worker.mjs');
}

let raw = '';
process.stdin.setEncoding('utf8');
// Decode on the stream, so a character split across chunks is not corrupted.
for await (const chunk of process.stdin) raw += chunk;

if (!raw.trim()) fail('stdin closed without a config (expected one JSON object).');

let config;
try {
  config = JSON.parse(raw);
} catch (err) {
  fail(`the config on stdin is not valid JSON: ${err.message}`);
}

const {
  cellId, dist, modelId, label, apiKey,
  prompt, wrapUpPrompt, contextLength, instructions, instructionsFile,
} = config;

// Check fields before any import or spend.
for (const [field, value] of [['cellId', cellId], ['dist', dist], ['modelId', modelId]]) {
  if (!value) fail(`config is missing required field "${field}".`);
}
// The key IS a config field again (round 2 → 3: argv → env → stdin). Naming
// the channel is what makes this error actionable.
if (!apiKey) fail('the config on stdin has no "apiKey" (the orchestrator puts the OpenRouter key there — never on argv, never in the environment).');
// runCase would run the default battery for a missing prompt, reported as this case.
if (typeof prompt !== 'string' || !prompt) {
  fail(`config for case "${config.caseId ?? '(unnamed)'}" has no "prompt" — refusing to run, because runCase() would silently fall back to the default battery prompt and bill it as this case.`);
}
// An arm with a file but no text would be identical to the others.
if (instructionsFile && (typeof instructions !== 'string' || !instructions)) {
  fail(`config for instruction arm "${config.instructionsId ?? '(unnamed)'}" names a file ("${instructionsFile}") but carries no resolved "instructions" text — refusing to run, because this config is byte-identical to every other arm's and would be billed as an instructions comparison.`);
}

let runCase;
let makeOpenRouterFactory;
try {
  // WHY pathToFileURL: a bare absolute path is not a valid ESM specifier on
  // Windows (`D:\...` parses as protocol 'd:' → ERR_UNSUPPORTED_ESM_URL_SCHEME).
  ({ runCase } = await import(pathToFileURL(path.join(dist, 'main/harness/eval/run-case.js')).href));
  ({ makeOpenRouterFactory } = await import(pathToFileURL(path.join(dist, 'main/harness/eval/openrouter-factory.js')).href));
} catch (err) {
  fail(`could not load the harness under test from "${dist}": ${err.message}`);
}

try {
  const run = await runCase({
    modelFactory: makeOpenRouterFactory(apiKey, modelId),
    modelId,
    label: label ?? modelId,
    prompt,
    wrapUpPrompt,
    contextLength,
    instructions,
  });
  // The only stdout line; run.error is mirrored to the top level.
  process.stdout.write(JSON.stringify({ cellId, run, error: run.error }));
} catch (err) {
  // runCase throws only before spending, so this means the run could not start.
  fail(`run "${cellId}" could not start: ${err instanceof Error ? err.message : String(err)}`);
}
