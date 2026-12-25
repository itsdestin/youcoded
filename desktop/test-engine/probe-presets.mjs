#!/usr/bin/env node
// Probe: --models-preset behaves as model-presets.ts assumes: [*] applies, a section overrides and
// reports source "preset", an unknown key is fatal, every denylisted key is real. Re-run on engine bumps.
//   node test-engine/probe-presets.mjs --binary <llama-server>  (needs a small .gguf in cache/)
import { spawn, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import net from 'net';
import { fileURLToPath } from 'url';

const argv = process.argv.slice(2);
const binary = argv[argv.indexOf('--binary') + 1];
if (!binary || binary.startsWith('--')) {
  console.error('usage: probe-presets.mjs --binary <llama-server>');
  process.exit(1);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(here, 'cache');
const gguf = fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).find((f) => f.endsWith('.gguf'));
if (!gguf) { console.error('FAIL: put a small .gguf in test-engine/cache/ first'); process.exit(1); }
const modelId = gguf.replace(/\.gguf$/i, '');

// A literal copy of RESERVED, so a mistyped key fails here instead of agreeing with itself.
const RESERVED_KEYS = [
  'ctx-size', 'n-gpu-layers', 'sleep-idle-seconds', 'host', 'port', 'model', 'models-dir',
  'models-preset', 'models-max', 'mmproj', 'alias', 'cache-type-k', 'cache-type-v',
  'hf-repo', 'hf-file', 'hf-token',
  'hf-repo-draft', 'model-url', 'docker-repo', 'mmproj-url', 'embd-gemma-default',
  'fim-qwen-1.5b-default', 'fim-qwen-3b-default', 'fim-qwen-7b-default', 'fim-qwen-7b-spec',
  'fim-qwen-14b-spec', 'fim-qwen-30b-default', 'gpt-oss-20b-default', 'gpt-oss-120b-default',
  'vision-gemma-4b-default', 'vision-gemma-12b-default', 'rpc', 'log-file', 'log-prompts-dir',
  'slot-save-path', 'lookup-cache-dynamic', 'tools', 'tools-runtime', 'agent',
  'mcp-servers-config', 'mcp-servers-json', 'video-ffmpeg-dir', 'media-path', 'path',
  'ui-mcp-proxy', 'api-key-file', 'api-prefix',
  'cache-disk', 'service-sock',
  'spec-draft-n-max', 'cpu-moe', 'temperature', 'top-k', 'top-p', 'min-p', 'repeat-penalty',
];
// Options the standard pin does not have yet (our own build's newer base does): checked where present.
const NEWER_ONLY = ['cache-disk', 'service-sock'];

let ok = true;
const fail = (msg) => { console.error(`FAIL: ${msg}`); ok = false; };
const pass = (msg) => console.log(`ok: ${msg}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-presets-'));
const emptyDir = path.join(tmp, 'empty');
fs.mkdirSync(emptyDir);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Run the engine against one preset file. Resolves once it is either listening
 *  (then it is killed) or dead. Never waits on a fixed sleep. */
function runEngine(iniPath, modelsDir) {
  return new Promise(async (resolve) => {
    const port = await freePort();
    const child = spawn(binary, [
      '--host', '127.0.0.1', '--port', String(port), '--no-webui',
      '--models-dir', modelsDir, '--models-preset', iniPath,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve({ ...result, stderr, port, child }); } };
    const timer = setTimeout(() => { child.kill(); finish({ listening: false, code: null }); }, 30_000);
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.includes('listening on')) { clearTimeout(timer); finish({ listening: true, code: null }); }
    });
    child.on('exit', (code) => { clearTimeout(timer); finish({ listening: false, code }); });
  });
}

// --- 1-3: the global block, the per-model override, and `source: preset` ------
{
  const ini = path.join(tmp, 'models.ini');
  fs.writeFileSync(ini, [
    '[*]', 'ctx-size = 4096', 'sleep-idle-seconds = 77', '',
    `[${modelId}]`, 'ctx-size = 2048', '',
  ].join('\n'));

  const run = await runEngine(ini, cacheDir);
  if (!run.listening) {
    fail(`the engine did not start with a valid preset (exit ${run.code})\n${run.stderr.split('\n').slice(-3).join('\n')}`);
  } else {
    const rows = (await (await fetch(`http://127.0.0.1:${run.port}/models`)).json()).data ?? [];
    run.child.kill();
    const row = rows.find((r) => r.id === modelId);
    if (!row) {
      fail(`GET /models did not list ${modelId}`);
    } else {
      const args = row.status?.args ?? [];
      const argOf = (name) => args[args.indexOf(name) + 1];
      // The child's rendered command line IS the merged preset — the global
      // reached it, and the model's own value beat the global's.
      if (argOf('--sleep-idle-seconds') !== '77') fail(`[*] sleep-idle-seconds did not reach the model child (args: ${args.join(' ')})`);
      else pass('[*] is honoured — its sleep-idle-seconds reached the model child');
      if (argOf('--ctx-size') !== '2048') fail(`a per-model ctx-size did not beat the global (got ${argOf('--ctx-size')})`);
      else pass('a per-model section overrides [*] for one key and inherits the rest');
      if (row.source !== 'preset') fail(`a sectioned model reported source '${row.source}', expected 'preset'`);
      else pass("a sectioned model reports source: 'preset'");
    }
  }
}

// --- 3b: the keys the settings controls write reach the model child -----------
{
  const ini = path.join(tmp, 'controls.ini');
  fs.writeFileSync(ini, [
    '[*]', 'ubatch-size = 1024', '',
    `[${modelId}]`, 'parallel = 2', 'threads = 3', 'ubatch-size = 256', 'temp = 0.3', 'top-k = 7', 'top-p = 0.5', 'min-p = 0.1', 'repeat-penalty = 1.2',
    'spec-draft-n-max = 4', 'cpu-moe = 1', '',
  ].join('\n'));
  const run = await runEngine(ini, cacheDir);
  if (!run.listening) {
    fail(`the engine did not accept the controls' keys (exit ${run.code})\n${run.stderr.split('\n').slice(-3).join('\n')}`);
  } else {
    const rows = (await (await fetch(`http://127.0.0.1:${run.port}/models`)).json()).data ?? [];
    run.child.kill();
    const args = rows.find((r) => r.id === modelId)?.status?.args ?? [];
    const want = [['--temperature', '0.3'], ['--top-k', '7'], ['--top-p', '0.5'], ['--min-p', '0.1'],
      ['--repeat-penalty', '1.2'], ['--spec-draft-n-max', '4'],
      ['--parallel', '2'], ['--threads', '3'], ['--ubatch-size', '256']]; // a model's own value beats [*]
    const missing = want.filter(([name, value]) => args[args.indexOf(name) + 1] !== value).map(([name]) => name);
    if (!args.includes('--cpu-moe')) missing.push('--cpu-moe');
    if (missing.length) fail(`these settings did not reach the model child: ${missing.join(', ')} (args: ${args.join(' ')})`);
    else pass('the reply, draft-length, expert and per-model speed keys reach the model child');
  }
}

// --- 4: an unrecognised key is FATAL, wherever it sits -----------------------
for (const [where, body] of [
  ['a per-model section', [`[${modelId}]`, 'not-a-real-flag = 7', '']],
  ['the [*] section', ['[*]', 'not-a-real-flag = 7', '']],
]) {
  const ini = path.join(tmp, 'bad.ini');
  fs.writeFileSync(ini, body.join('\n'));
  const run = await runEngine(ini, cacheDir);
  if (run.listening) {
    run.child.kill();
    fail(`an unrecognised key in ${where} did NOT stop the engine — the save-time check in model-presets.ts is now the only thing between a typo and a broken engine, and this probe can no longer prove it is needed`);
  } else if (run.code === 0) {
    fail(`an unrecognised key in ${where} exited 0`);
  } else if (!/not recognized in preset/.test(run.stderr)) {
    fail(`an unrecognised key in ${where} exited ${run.code}, but not with the message model-presets.ts quotes:\n${run.stderr.split('\n').slice(-3).join('\n')}`);
  } else {
    pass(`an unrecognised key in ${where} is fatal (exit ${run.code}) — "${/(option '.*?' not recognized in preset '.*?')/.exec(run.stderr)?.[1]}"`);
  }
}

// --- 5: every reserved key is a real option ---------------------------------
{
  // A denylist entry that is not a real option means the real one's name moved and is unprotected.
  const ini = path.join(tmp, 'reserved.ini');
  const help = spawnSync(binary, ['--help'], { encoding: 'utf8' }).stdout ?? '';
  const keys = RESERVED_KEYS.filter((k) => !NEWER_ONLY.includes(k) || help.includes(`--${k} `));
  fs.writeFileSync(ini, ['[probe]', ...keys.map((k) => `${k} = 1`), ''].join('\n'));
  const run = await runEngine(ini, emptyDir);
  if (!run.listening && /not recognized in preset/.test(run.stderr)) {
    fail(`a reserved key is not a real option on this build: ${/option '(.*?)' not recognized/.exec(run.stderr)?.[1]}`);
  } else {
    if (run.child) run.child.kill();
    pass(`all ${keys.length} reserved keys are real options on this build`);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
if (!ok) process.exit(1);
console.log('PASS: probe-presets');
