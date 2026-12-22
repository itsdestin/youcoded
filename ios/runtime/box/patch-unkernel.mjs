// patch-unkernel.mjs <dir with web.mjs>: the engine starts threads from blob: URLs, which an iPhone
// app's page cannot, so write them as real files. Fails loudly if the engine's shape changes.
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
