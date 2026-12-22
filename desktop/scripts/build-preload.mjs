#!/usr/bin/env node
// Bundles preload.ts and what it imports into the one file Electron loads, dist/main/preload.js, over tsc's copy.
// WHY: a sandboxed preload can require nothing but `electron`, so tsc's output (which requires ../shared/*) cannot
// load and the window would have no window.claude. Run after every `tsc` that produces an app (package.json).
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktop = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPreload(outDir = path.join(desktop, 'dist', 'main')) {
  const { build } = await import('vite');
  await build({
    configFile: false,
    root: desktop,
    logLevel: 'warn',
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      target: 'node20',
      lib: { entry: path.join(desktop, 'src', 'main', 'preload.ts'), formats: ['cjs'], fileName: () => 'preload.js' },
      rollupOptions: { external: ['electron'] },
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildPreload(process.argv[2]);
