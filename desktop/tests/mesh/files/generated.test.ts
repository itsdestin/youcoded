// A person's folder called "out" or "build" syncs; one a program generated stays out (plan 2026-12-22-mesh-nothing-stuck).
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

describe('folders with the names builds use', () => {
  it('sync when nothing says a program made them, and stay out when something does', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    for (const d of ['build', 'dist', 'out', 'target', 'venv']) w.write('A', `school/${d}/essay.txt`, d);
    w.write('A', 'app/package.json', '{}\n'); w.write('A', 'app/dist/bundle.js', 'x\n'); w.write('A', 'app/build/o.o', 'x\n');
    w.write('A', 'py/venv/pyvenv.cfg', 'home = x\n'); w.write('A', 'py/venv/lib/a.py', 'x\n');
    w.write('A', 'rs/Cargo.toml', '\n'); w.write('A', 'rs/target/debug/bin', 'x\n');
    w.write('A', 'node_modules/m/i.js', 'x\n');
    await w.quiesce();
    const mine = ['build', 'dist', 'out', 'target', 'venv'].map((d) => `school/${d}/essay.txt`);
    expect(w.files('B')).toEqual(['app/package.json', 'rs/Cargo.toml', ...mine].sort());
    // what already syncs keeps syncing when a project file appears beside it later: nothing is taken for removed
    w.write('A', 'school/package.json', '{}\n'); w.write('A', 'school/out/essay.txt', 'edited'); await w.quiesce(); await w.quiesce();
    expect(w.read('B', 'school/out/essay.txt')).toBe('edited');
    expect(w.read('B', 'school/build/essay.txt')).toBe('build');
  }, 600_000);
});
