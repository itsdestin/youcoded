// With the Mesh off, starting the app loads none of the Mesh: only the small hand-over points the rest of the app is written against.
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => ({ boot: 0 }));
vi.mock('../src/main/mesh/boot-hook', () => { loaded.boot++; return {}; });

const MAIN = path.resolve(__dirname, '../src/main');

/** Every file loaded as soon as `entry` is: static imports that survive compiling (type-only ones do not; `import()` is later). */
function loadedAtStart(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    for (const s of ts.createSourceFile('x.js', js, ts.ScriptTarget.ES2022).statements) {
      const from = ts.isImportDeclaration(s) || ts.isExportDeclaration(s) ? s.moduleSpecifier : undefined;
      if (!from || !ts.isStringLiteral(from) || !from.text.startsWith('.')) continue;
      const base = path.resolve(path.dirname(file), from.text);
      const next = [`${base}.ts`, path.join(base, 'index.ts')].find((f) => fs.existsSync(f));
      if (next) walk(next);
    }
  };
  walk(path.join(MAIN, entry));
  return [...seen].map((f) => path.relative(MAIN, f).split(path.sep).join('/'));
}

// Tiny, and called synchronously by code that runs with the Mesh off. This list only shrinks.
const HAND_OVER_POINTS = [
  'active.ts', 'carried-mode.ts', 'control/settings.ts', 'crypto/errors.ts', 'files/git-exclude.ts', 'files/mesh-roots.ts',
  'files/missing-words.ts', 'move-bridge.ts', 'read-state.ts', 'super-host-role.ts', 'watch/app-bridge.ts', 'watch/clock.ts',
];

describe('with the Mesh off', () => {
  it.each(['main.ts', 'headless/headless-boot.ts'])('%s loads no Mesh code at start beyond the hand-over points', (entry) => {
    const mesh = loadedAtStart(entry).filter((f) => f.startsWith('mesh/')).map((f) => f.slice(5));
    expect(mesh.filter((f) => !HAND_OVER_POINTS.includes(f))).toEqual([]);
  });

  it('starting it and asking it about automations loads nothing more', async () => {
    const { startMeshIfWanted, lateAutomationMesh } = await import('../src/main/mesh-late');
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-off-'));
    const automations = lateAutomationMesh();
    automations.answerWith(async () => ({}) as never);
    expect(await startMeshIfWanted({ userData, packaged: true } as never)).toBeNull();
    expect(await automations.peers()).toBeNull();
    expect(await automations.leftSet()).toBe(false);
    expect(loaded.boot).toBe(0);
  });
});
