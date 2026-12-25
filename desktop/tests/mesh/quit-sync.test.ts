// What quitting waits for, and when the close window says that some chats may not have synced.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitForSent, warnAtQuit, type QuitSyncPort } from '../../src/main/mesh/quit-sync';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quit-sync-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const port = (o: { waiting?: () => number; one?: boolean; connected?: boolean; nobody?: boolean } = {}): QuitSyncPort => ({
  dir, oneDevice: () => o.one ?? false, poke: async () => undefined, waiting: o.waiting ?? (() => 0), connected: () => o.connected ?? true, nobodyToReach: async () => o.nobody ?? false,
});

describe('quitting', () => {
  it('says nothing when nothing waits', async () => { expect(await warnAtQuit(port())).toBe(false); });
  it('waits for what is on its way and then says nothing', async () => {
    let left = 3;
    expect(await warnAtQuit(port({ waiting: () => Math.max(0, left--) }))).toBe(false);
  });
  it('says so when it cannot go in time, and never waits past the limit', async () => {
    const t = Date.now();
    expect(await warnAtQuit(port({ waiting: () => 1 }), 500)).toBe(true);
    expect(Date.now() - t).toBeLessThan(2_000);
  });
  it('does not wait at all while offline', async () => {
    const t = Date.now();
    expect(await warnAtQuit(port({ waiting: () => 1, connected: false }))).toBe(true);
    expect(Date.now() - t).toBeLessThan(1_000);
  });
  it('a read that never finishes does not hold the quit', async () => {
    expect(await warnAtQuit({ ...port(), poke: () => new Promise<void>(() => undefined) }, 300)).toBe(false);
  });
  it('lines already waited out are not waited for again; more lines than then are', async () => {
    let left = 1; let looks = 0; const p = port({ waiting: () => { looks++; return left; } });
    expect(await waitForSent(p, 500)).toBe(false); expect(looks).toBeGreaterThan(1);
    looks = 0; expect(await waitForSent(p, 500)).toBe(false); expect(looks).toBe(1);
    left = 2; looks = 0; expect(await waitForSent(p, 500)).toBe(false); expect(looks).toBeGreaterThan(1);
  });
  it('never tells a person with one device', async () => { expect(await warnAtQuit(port({ one: true, waiting: () => 1, connected: false }))).toBe(false); });
  it('with nobody to reach at all, says it once', async () => {
    const p = port({ waiting: () => 1, connected: false, nobody: true });
    expect(await warnAtQuit(p)).toBe(true);
    expect(await warnAtQuit(p)).toBe(false);
  });
});
