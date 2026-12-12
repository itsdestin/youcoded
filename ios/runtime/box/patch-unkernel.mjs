// patch-unkernel.mjs <folder holding the engine's web.mjs>
//
// The unkernel engine starts its helper threads (one per extra processor, one per WASI program, and its optional
// kernel thread) from scripts it carries as text and turns into "blob:" addresses. WHY this rewrites them into
// real files beside web.mjs: on an iPhone, a page served from the app's own address scheme cannot start a thread
// from a blob address. Seen on Destin's iPhone, 2026-12-12, engine 0.3.0-261211, four processors asked:
//   "CPU 1: Error: CPU 1's worker failed to start (its script did not load, or threw before it ran)"
// and the kernel ended at once, so Claude Code did not start. The same was true of our own probe thread
// (shared-probe.js is a real file for this reason).
//
// Run by ios/build-resources.sh after the engine is copied. It fails loudly if the engine's shape changed, so a
// version bump cannot silently bring the fault back.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const dir = process.argv[2];
const file = path.join(dir, 'web.mjs');
let text = fs.readFileSync(file, 'utf8');
const made = [];
for (const fn of ['inlineCpuUrl', 'inlineWorkerUrl', 'inlineWasiUrl']) {
  const open = `new Worker(${fn}("`;
  const at = text.indexOf(open);
  if (at < 0 || text.indexOf(open, at + 1) >= 0) throw new Error(`patch-unkernel: expected exactly one "${open}" in web.mjs`);
  const start = at + open.length - 1;            // the opening quote of the script's text
  let end = start + 1;
  while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
  const literal = text.slice(start, end + 1);
  if (text[end + 1] !== ')') throw new Error(`patch-unkernel: ${fn}'s script is not the call's only argument`);
  // The literal is a plain double-quoted string; evaluating it turns its escapes back into the script's text.
  const script = vm.runInNewContext(literal);
  const tag = /^\/\*unkernel-worker:(\w+)\*\//.exec(script)?.[1];
  if (!tag) throw new Error(`patch-unkernel: ${fn}'s script does not begin with its unkernel-worker tag`);
  const name = `inline-${tag}.js`;
  fs.writeFileSync(path.join(dir, name), script);
  text = text.slice(0, at) + `new Worker(new URL("./${name}", import.meta.url` + text.slice(end + 1);
  made.push(name);
}
fs.writeFileSync(file, text);
console.log(`patch-unkernel: ${made.join(', ')} written beside web.mjs`);
