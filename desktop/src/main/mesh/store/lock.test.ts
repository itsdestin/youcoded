// The store lock belongs to the operating system: it ends when its process does, however that happens.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock } from './lock';

let dir: string; let root: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-lock-')); root = path.join(dir, 'store'); fs.mkdirSync(root); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A second real process that takes the lock and stays alive. */
async function holder(): Promise<{ kill: () => Promise<void> }> {
  const out = path.join(dir, 'js');
  for (const [from, to] of [['lock.ts', 'mesh/store/lock.js'], ['errors.ts', 'mesh/store/errors.js'], ['../../headless/host-os.ts', 'headless/host-os.js']]) {
    fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true });
    fs.writeFileSync(path.join(out, to), ts.transpileModule(fs.readFileSync(path.join(__dirname, from), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText);
  }
  const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(out, 'mesh/store/lock.js'))}).acquireLock(${JSON.stringify(root)}).then(() => { console.log('held'); setInterval(() => {}, 1000); })`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = new Promise<void>((r) => child.once('exit', () => r()));
  await new Promise<void>((res, rej) => { child.stdout!.once('data', () => res()); child.once('exit', (c) => rej(new Error(`holder exited ${c}`))); });
  return { kill: async () => { child.kill('SIGKILL'); await gone; } };
}

describe('the store lock', () => {
  it('refuses while another process holds it, and is free as soon as that process is killed', async () => {
    const h = await holder();
    await expect(acquireLock(root)).rejects.toMatchObject({ code: 'store-locked' });
    await h.kill();
    await (await acquireLock(root)).release();
  }, 30_000);

  // a lock file that cannot be written must not let two processes in
  it('a read-only lock file never lets two processes hold the store', async () => {
    const file = path.join(root, 'LOCK.db');
    fs.writeFileSync(file, ''); fs.chmodSync(file, 0o444);
    const other = await holder().catch(() => null);
    const mine = await acquireLock(root).catch(() => null);
    const both = !!other && !!mine;
    await mine?.release(); await other?.kill(); fs.chmodSync(file, 0o644);
    expect(both).toBe(false);
    await (await acquireLock(root)).release();
    expect(fs.statSync(file).size, 'the lock file stays empty').toBe(0);
  }, 30_000);

  // a lock file that cannot be locked is a store that cannot start, said like every other store failure
  it('a damaged, read-only or unopenable lock file gives a store error, not the database one', async () => {
    const file = path.join(root, 'LOCK.db');
    const refused = () => expect(acquireLock(root)).rejects.toMatchObject({ name: 'StoreError', code: 'corrupt', message: expect.stringContaining('LOCK.db') });
    fs.writeFileSync(file, 'this is not a database, '.repeat(40)); await refused();
    fs.writeFileSync(file, ''); fs.chmodSync(file, 0o444);
    if (process.getuid?.() !== 0) await refused();   // (root writes a read-only file all the same)
    fs.rmSync(file, { force: true }); fs.mkdirSync(file); await refused();
    fs.rmdirSync(file);
    await (await acquireLock(root)).release();
  });

  it('a second open in the same process is refused, and is allowed after release', async () => {
    const a = await acquireLock(root);
    await expect(acquireLock(root)).rejects.toMatchObject({ code: 'store-locked' });
    await a.release();
    await (await acquireLock(root)).release();
  });
});
