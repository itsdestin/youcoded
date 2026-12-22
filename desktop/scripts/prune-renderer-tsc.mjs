#!/usr/bin/env node
// prune-renderer-tsc.mjs [distDir] — run straight after `tsc`, before `vite build`.
// WHY: tsc writes every renderer source into dist/renderer as loose JS, and Vite does not empty that
// folder, so it would all ship. Only what dist/main and dist/shared require() is kept.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Over-matching (a require named in a comment) only keeps an extra file.
const REQUIRE = /\b(?:require|import)\s*\(\s*(["'])(\.{1,2}\/[^"'\n]+)\1/g;

const walk = (dir) => fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
  : [];
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();

/** Deletes every file under <dist>/renderer that nothing in <dist>/main or <dist>/shared loads. Returns the kept ones. */
export function pruneRenderer(dist) {
  const renderer = path.join(dist, 'renderer') + path.sep;
  const queue = [...walk(path.join(dist, 'main')), ...walk(path.join(dist, 'shared'))].filter((f) => f.endsWith('.js'));
  if (!queue.length) throw new Error(`No compiled backend under ${dist}: run tsc first.`);
  const kept = new Set();
  while (queue.length) {
    const file = queue.pop();
    for (const [, , spec] of fs.readFileSync(file, 'utf8').matchAll(REQUIRE)) {
      const base = path.resolve(path.dirname(file), spec);
      const target = [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')].find(isFile);
      if (!target?.startsWith(renderer) || kept.has(target)) continue;
      kept.add(target);
      if (target.endsWith('.js')) queue.push(target);
    }
  }
  for (const file of walk(renderer)) if (!kept.has(file)) fs.rmSync(file);
  const sweep = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) sweep(path.join(dir, e.name));
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  };
  if (fs.existsSync(renderer)) sweep(renderer);
  return [...kept].map((f) => path.relative(dist, f).split(path.sep).join('/')).sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url)));
  console.log(`[prune-renderer-tsc] kept: ${pruneRenderer(dist).join(', ') || 'nothing'}`);
}
