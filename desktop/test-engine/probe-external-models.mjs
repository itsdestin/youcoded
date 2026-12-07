#!/usr/bin/env node
// Probe: models that live OUTSIDE --models-dir (card #333, external drives). The app serves them by
// writing one preset section per model — `[id]` + `model = <absolute path>` (+ `mmproj = <path>` for
// a vision model) — instead of copying anything into the models dir. model-folders.ts and
// model-presets.ts assume exactly what this asserts against the pinned binary:
//   1. a `model =` path works at any depth and with spaces in the path, and the model is listed
//      with source 'preset' and its child command line carrying `--model <path>`;
//   2. a path that does NOT exist is not fatal at startup (an unplugged drive must not stop the engine);
//   3. `mmproj = <path>` becomes `--mmproj <path>` and the model reports image input — only run
//      when test-engine/cache/ also holds an `mmproj*.gguf` (optional: --mmproj <file> overrides).
// Cheap: GET /models shows each model's command line WITHOUT loading it.
// Usage: node test-engine/probe-external-models.mjs --binary <llama-server>
//        (a small .gguf — or a symlink to one — in test-engine/cache/ first)
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import net from 'net';
import { fileURLToPath } from 'url';

const argv = process.argv.slice(2);
const binary = argv[argv.indexOf('--binary') + 1];
if (!binary || binary.startsWith('--')) { console.error('usage: probe-external-models.mjs --binary <llama-server> [--mmproj <file>]'); process.exit(1); }
const here = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(here, 'cache');
const files = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
const gguf = files.find((f) => f.endsWith('.gguf') && !/mmproj/i.test(f));
if (!gguf) { console.error('FAIL: put a small .gguf in test-engine/cache/ first'); process.exit(1); }
const mmprojArg = argv.includes('--mmproj') ? argv[argv.indexOf('--mmproj') + 1] : null;
const mmproj = mmprojArg ?? (files.find((f) => /mmproj.*\.gguf$/i.test(f)) ? path.join(cacheDir, files.find((f) => /mmproj.*\.gguf$/i.test(f))) : null);

let ok = true;
const fail = (m) => { console.error(`FAIL: ${m}`); ok = false; };
const pass = (m) => console.log(`ok: ${m}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-external-'));
const emptyDir = path.join(tmp, 'empty'); fs.mkdirSync(emptyDir);
// A "drive" with a space in its name, the model three folders down: the awkward case.
const deep = path.join(tmp, 'My Drive', 'ai models', 'sub dir'); fs.mkdirSync(deep, { recursive: true });
const modelPath = path.join(deep, gguf);
fs.symlinkSync(path.join(cacheDir, gguf), modelPath);   // reading through a link is fine; the APP never lists links
const missingPath = path.join(tmp, 'Unplugged Drive', 'gone.gguf');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
function runEngine(iniPath) {
  return new Promise(async (resolve) => {
    const port = await freePort();
    const child = spawn(binary, ['--host', '127.0.0.1', '--port', String(port), '--no-webui', '--models-dir', emptyDir, '--models-preset', iniPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; let done = false;
    const finish = (r) => { if (!done) { done = true; resolve({ ...r, stderr, port, child }); } };
    const timer = setTimeout(() => { child.kill(); finish({ listening: false, code: null }); }, 30_000);
    child.stderr.on('data', (d) => { stderr += d; if (stderr.includes('listening on')) { clearTimeout(timer); finish({ listening: true, code: null }); } });
    child.on('exit', (code) => { clearTimeout(timer); finish({ listening: false, code }); });
  });
}

const sections = ['[*]', 'ctx-size = 2048', '', '[ext-deep]', `model = ${modelPath}`, '', '[ext-missing]', `model = ${missingPath}`, '',
  // A vision file that is not there (drive unplugged mid-way): must not stop the engine either.
  '[ext-badproj]', `model = ${modelPath}`, `mmproj = ${path.join(tmp, 'Unplugged Drive', 'mmproj-gone.gguf')}`, ''];
if (mmproj) sections.push('[ext-vision]', `model = ${modelPath}`, `mmproj = ${mmproj}`, '');
const ini = path.join(tmp, 'models.ini');
fs.writeFileSync(ini, sections.join('\n'));
const run = await runEngine(ini);
if (!run.listening) {
  fail(`the engine did not start with external model sections (exit ${run.code})\n${run.stderr.split('\n').slice(-3).join('\n')}`);
} else {
  const rows = (await (await fetch(`http://127.0.0.1:${run.port}/models`)).json()).data ?? [];
  run.child.kill();
  const row = rows.find((r) => r.id === 'ext-deep');
  const args = row?.status?.args ?? [];
  if (!row) fail('GET /models did not list the external model');
  else if (args[args.indexOf('--model') + 1] !== modelPath) fail(`child --model was not the external path (args: ${args.join(' ')})`);
  else pass('a `model =` path with spaces, three folders down, is listed and reaches the child as --model');
  if (!rows.find((r) => r.id === 'ext-missing')) fail('a model whose path is missing was not listed');
  else pass('a missing path (an unplugged drive) does not stop the engine from starting');
  if (!rows.find((r) => r.id === 'ext-badproj')) fail('a model whose mmproj path is missing was not listed');
  else pass('a missing `mmproj` path does not stop the engine from starting');
  if (mmproj) {
    const v = rows.find((r) => r.id === 'ext-vision');
    const vargs = v?.status?.args ?? [];
    if (vargs[vargs.indexOf('--mmproj') + 1] !== mmproj) fail(`mmproj key did not become --mmproj (args: ${vargs.join(' ')})`);
    else if (!(v.architecture?.input_modalities ?? []).includes('image')) fail('a model with an mmproj preset key did not report image input');
    else pass('`mmproj = <path>` becomes --mmproj and the model reports image input');
  } else console.log('skip: no mmproj*.gguf in test-engine/cache/ (pass --mmproj <file> to check vision)');
}
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
process.exit(ok ? 0 : 1);
