// What goes in the installer (and the phone's backend, installed with --omit=dev) is "dependencies".
// The screen's libraries are compiled into dist/renderer by Vite, so they belong in devDependencies;
// listed as dependencies they ship a second time as raw packages (~30 MB). And a library the
// background side requires MUST be a dependency, or only the packaged app fails.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import * as ts from 'typescript';
import viteConfig from '../vite.config';

const DESKTOP = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
const dependencies = Object.keys(pkg.dependencies);

const CODE = /\.(ts|tsx|js|cjs|mjs)$/;
function codeFiles(dir: string): string[] {
  return (fs.readdirSync(path.join(DESKTOP, dir), { recursive: true }) as string[])
    .filter((f) => CODE.test(f) && !f.endsWith('.d.ts') && !/\.test\./.test(f))
    .map((f) => path.join(DESKTOP, dir, f));
}

/** scripts/ is shipped except what electron-builder.yml excludes; read the same list it does. */
function shippedScripts(): string[] {
  const yml = fs.readFileSync(path.join(DESKTOP, 'electron-builder.yml'), 'utf8');
  const excluded: string[] = [];
  for (const [, pattern] of yml.matchAll(/^\s*- "!scripts\/([^"]+)"/gm)) {
    const braces = /^\{([^}]+)\}(.*)$/.exec(pattern);
    for (const name of braces ? braces[1].split(',') : [pattern]) excluded.push(name.replace(/\/?\*\*$/, ''));
  }
  return codeFiles('scripts').filter((f) => {
    const rel = path.relative(path.join(DESKTOP, 'scripts'), f).replace(/\\/g, '/');
    return !excluded.some((e) => rel === e || rel.startsWith(`${e}/`));
  });
}

/** Everything the file loads at run time (type-only imports vanish in the compiled form). */
function loads(file: string): string[] {
  const source = fs.readFileSync(file, 'utf8');
  const js = ts.transpileModule(source, {
    fileName: file.endsWith('.tsx') ? 'virtual.tsx' : 'virtual.ts',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, allowJs: true },
  }).outputText;
  // preProcessFile lists require() and import() at any depth, and never text inside strings or comments.
  return ts.preProcessFile(js, true, true).importedFiles.map((f) => f.fileName);
}

function resolveRelative(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts'), base]) {
    if (CODE.test(c) && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

const nameOf = (spec: string) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

/** package -> one file that loads it, over everything that runs outside the screen. */
const used = new Map<string, string>();

beforeAll(() => {
  const queue = [...codeFiles('src/main'), ...codeFiles('src/shared'), ...codeFiles('hook-scripts'), ...shippedScripts()];
  const seen = new Set(queue);
  while (queue.length) {
    const file = queue.pop()!;
    for (const spec of loads(file)) {
      if (spec.startsWith('.')) {
        const target = resolveRelative(file, spec);
        if (target && !seen.has(target)) { seen.add(target); queue.push(target); }
      } else if (!spec.startsWith('node:') && !builtinModules.includes(nameOf(spec))) {
        used.set(nameOf(spec), path.relative(DESKTOP, file));
      }
    }
  }
}, 180_000);

describe('the installer carries exactly the libraries the background side loads', () => {
  it('every library it loads is a dependency', () => {
    // electron is the app's own runtime, not a packaged library.
    const missing = [...used].filter(([name]) => name !== 'electron' && !dependencies.includes(name));
    expect(missing).toEqual([]);
  });

  it('no dependency is only for the screen (put those in devDependencies)', () => {
    expect(dependencies.filter((name) => !used.has(name))).toEqual([]);
  });

  // Their raw packages (with the licence files) no longer ship, so the build must write the notices itself.
  it('the build writes the licence texts of what it compiles into the screen', () => {
    expect((viteConfig as { build?: { license?: unknown } }).build?.license).toBeTruthy();
  });
});
