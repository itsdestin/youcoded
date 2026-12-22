#!/usr/bin/env node
// Probe: the router serves our downloader's naming (single, multi-part, folder) under the ids
// cache-scan.ts computes; downloads a ~0.4GB model once. Re-run on engine bumps.
//   node probe-download.mjs --binary <llama-server>
import { spawn, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const argv = process.argv.slice(2);
const binary = argv[argv.indexOf('--binary') + 1];
if (!binary) { console.error('usage: probe-download.mjs --binary <llama-server>'); process.exit(1); }
const here = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(here, 'cache');
fs.mkdirSync(cacheDir, { recursive: true });

const REPO = 'unsloth/Qwen3-0.6B-GGUF';
const FILE = 'Qwen3-0.6B-Q4_K_M.gguf';
const dest = path.join(cacheDir, FILE);
if (!fs.existsSync(dest)) {
  console.log(`downloading ${REPO}/${FILE} (~0.4GB, one-time)…`);
  const res = await fetch(`https://huggingface.co/${REPO}/resolve/main/${FILE}`);
  if (!res.ok) { console.error(`FAIL: HF download HTTP ${res.status}`); process.exit(1); }
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

// Split with the sibling llama-gguf-split; the part count varies, so find part 00001.
const splitBin = binary.replace(/llama-server(\.exe)?$/i, (_m, ext) => `llama-gguf-split${ext ?? ''}`);
if (!fs.readdirSync(cacheDir).some((f) => /SPLIT-00001-of-\d{5}\.gguf$/.test(f))) {
  for (const f of fs.readdirSync(cacheDir)) if (/SPLIT-\d{5}-of-\d{5}\.gguf$/.test(f)) fs.rmSync(path.join(cacheDir, f));
  console.log('splitting into parts with llama-gguf-split…');
  const sp = spawnSync(splitBin, ['--split', '--split-max-size', '250M', dest, path.join(cacheDir, 'Qwen3-0.6B-SPLIT')], { stdio: 'inherit' });
  if (sp.status !== 0) { console.error('FAIL: llama-gguf-split exited nonzero'); process.exit(1); }
}
const firstPart = fs.readdirSync(cacheDir).find((f) => /SPLIT-00001-of-\d{5}\.gguf$/.test(f));
if (!firstPart) { console.error('FAIL: split produced no 00001 part'); process.exit(1); }
const expectedSingleId = FILE.replace(/\.gguf$/i, '');
const expectedSplitId = firstPart.replace(/\.gguf$/i, '');  // == cache-scan's id for a split model

// Folder layout, hardlinked. Folder names differ from the flat ids: a flat file and a folder with one
// name are ONE id and which gets served is unpredictable, so the app never creates the pair.
const FOLDER_ID = 'Qwen3-0.6B-DIR-Q4_K_M';
const folderDir = path.join(cacheDir, FOLDER_ID);
if (!fs.existsSync(path.join(folderDir, `${FOLDER_ID}.gguf`))) {
  fs.mkdirSync(folderDir, { recursive: true });
  fs.linkSync(dest, path.join(folderDir, `${FOLDER_ID}.gguf`));
}
// A SPLIT set inside a folder: the folder is named after part 1, exactly as the
// downloader names it, and the parts keep their own -00001-of-000NN names.
const splitParts = fs.readdirSync(cacheDir).filter((f) => /SPLIT-\d{5}-of-\d{5}\.gguf$/.test(f)).sort();
const dirSplitId = firstPart.replace('SPLIT', 'DIRSPLIT').replace(/\.gguf$/i, '');
const dirSplitDir = path.join(cacheDir, dirSplitId);
if (!fs.existsSync(path.join(dirSplitDir, `${dirSplitId}.gguf`))) {
  fs.mkdirSync(dirSplitDir, { recursive: true });
  for (const f of splitParts) fs.linkSync(path.join(cacheDir, f), path.join(dirSplitDir, f.replace('SPLIT', 'DIRSPLIT')));
}

const PORT = 9974;
// --models-dir is what finds these files (LLAMA_CACHE only tracks -hf); without it /models is empty.
const child = spawn(binary, ['--host', '127.0.0.1', '--port', String(PORT), '--no-webui', '--jinja', '--models-dir', cacheDir, '--models-max', '4', '-c', '4096'],
  { env: { ...process.env, LLAMA_CACHE: cacheDir }, stdio: ['ignore', 'inherit', 'inherit'] });
const deadline = Date.now() + 30_000;
while (Date.now() < deadline) {
  try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 250));
}
const models = await (await fetch(`http://127.0.0.1:${PORT}/models`)).json();
const ids = (models.data ?? models.models ?? models ?? []).map((m) => m.id ?? m.name);
console.log('router ids:', ids);
for (const [label, id] of [
  ['single-file', expectedSingleId],
  ['multi-part', expectedSplitId],
  // A folder model's id is the folder name; cache-scan.ts depends on it.
  ['foldered single-file', FOLDER_ID],
  ['foldered multi-part', dirSplitId],
]) {
  if (!ids.includes(id)) {
    child.kill();
    console.error(`FAIL: router does not serve the ${label} id '${id}' — flat-basename naming drifted; fix model-downloader/cache-scan + engine-dependencies.md`);
    process.exit(1);
  }
}
// Chat round-trip against the MULTI-PART model — proves a split model actually
// LOADS + serves under its part-1 id, not merely lists.
const chat = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: expectedSplitId, messages: [{ role: 'user', content: 'Say: pong' }] }),
});
const out = await chat.json();
child.kill();
console.log('multi-part reply:', JSON.stringify(out.choices?.[0]?.message?.content ?? null));
if (chat.status !== 200) { console.error('FAIL: multi-part chat round-trip'); process.exit(1); }
// A flat file and folder of one name: assert only that ONE is served, then delete the pair.
const collDir = path.join(cacheDir, '_collision');
fs.rmSync(collDir, { recursive: true, force: true });
fs.mkdirSync(path.join(collDir, 'COLL-Q4_K_M'), { recursive: true });
fs.linkSync(dest, path.join(collDir, 'COLL-Q4_K_M', 'COLL-Q4_K_M.gguf'));
fs.linkSync(dest, path.join(collDir, 'COLL-Q4_K_M.gguf'));
const collPort = PORT + 1;
const collChild = spawn(binary, ['--host', '127.0.0.1', '--port', String(collPort), '--no-webui', '--jinja',
  '--models-dir', collDir, '--models-max', '4', '-c', '4096'],
  { env: { ...process.env, LLAMA_CACHE: collDir }, stdio: ['ignore', 'inherit', 'inherit'] });
const collDeadline = Date.now() + 30_000;
while (Date.now() < collDeadline) {
  try { if ((await fetch(`http://127.0.0.1:${collPort}/health`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 250));
}
const collModels = await (await fetch(`http://127.0.0.1:${collPort}/models`)).json();
const collRows = (collModels.data ?? []).filter((m) => (m.id ?? m.name) === 'COLL-Q4_K_M');
const servedFrom = collRows.map((m) => {
  const a = m.status?.args ?? [];
  return a[a.indexOf('--model') + 1].includes(`${path.sep}COLL-Q4_K_M${path.sep}`) ? 'folder' : 'flat';
});
collChild.kill();
fs.rmSync(collDir, { recursive: true, force: true });
console.log(`collision: ${collRows.length} row(s) for 'COLL-Q4_K_M', served from ${JSON.stringify(servedFrom)}`);
if (collRows.length !== 1) {
  console.error(`FAIL: a flat file and a folder of the same name produced ${collRows.length} rows, not 1 — the id collision this build resolves silently now behaves differently; re-read the collision note in engine-dependencies.md before changing ModelDownloader.start`);
  process.exit(1);
}
console.log(`  (which of the two is served is NOT predictable — do not write down a winner)`);

console.log(`PASS: single-file ('${expectedSingleId}') and multi-part ('${expectedSplitId}') GGUFs are served under their FILENAME ids, foldered ones ('${FOLDER_ID}', '${dirSplitId}') under their FOLDER ids, and a flat/folder name collision collapses to exactly one unpredictable row`);
