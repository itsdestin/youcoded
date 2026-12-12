// The control store's list of chats is read from the disk once and then kept up to date. These pin the ways the kept list could miss a chat (which other devices would then never be told of).
import { afterEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { ControlStore } from '../../src/main/mesh/store/control';
import { realFs, type Fs, type FileLike } from '../../src/main/mesh/store/fsio';
import { tmpRoot } from '../../src/main/mesh/store/testkit';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { ControlLog, type ControlStoreLike } from '../../src/main/mesh/control';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

/** The real disk, with a gate on reading `log.bin` files and a switch that makes the next write's sync fail (the bytes are already written by then). */
function gated() {
  const st = { gate: null as Promise<void> | null, reading: 0, holdAt: 1, failSync: false };
  const fs: Fs = {
    ...realFs,
    // (read first, then wait: the scan holds what it read while the test changes the disk)
    readFile: async (p) => { const r = await realFs.readFile(p); if (p.endsWith('log.bin') && st.gate && ++st.reading >= st.holdAt) await st.gate; return r; },
    open: async (p, o) => {
      const f = await realFs.open(p, o);
      const w: FileLike = { ...f, write: (b, pos) => f.write(b, pos), read: (pos, len) => f.read(pos, len), size: () => f.size(), truncate: (n) => f.truncate(n), close: () => f.close(),
        sync: async () => { await f.sync(); if (st.failSync && p.endsWith('log.bin')) { st.failSync = false; throw new Error('disk said no after writing'); } } };
      return w;
    },
  };
  return { st, fs };
}
async function world() {
  const t = await tmpRoot('mesh-ctlindex-'); cleanups.push(t.cleanup);
  const g = gated(); const cs = new ControlStore(g.fs, path.join(t.dir, 'control'));
  const id = generateIdentity();
  const store: ControlStoreLike = { appendControl: (e) => cs.append(e), controlLog: (c) => cs.log(c), controlChats: () => cs.chats() };
  const log = new ControlLog({ store, identity: id, signKeyFor: (d) => (d.equals(id.deviceId) ? id.signKey : null), link: { follow: () => {}, sendLive: () => true, sendDurable: async () => ({ counter: 1 }) }, setId: Buffer.alloc(32, 1), now: () => 1 });
  return { cs, log, ...g };
}
const rel = (): { p: Promise<void>; go: () => void } => { let go = (): void => undefined; const p = new Promise<void>((r) => { go = r; }); return { p, go }; };

describe('the control store\'s list of chats', () => {
  it('two first calls that overlap share one read, and a chat written while it runs is in both answers and in the kept list', async () => {
    const w = await world();
    await w.log.rename('synthetic:one', 'x');
    const open = rel(); w.st.gate = open.p;
    const a = w.cs.chats(); const b = w.cs.chats();
    await new Promise((r) => setTimeout(r, 30));
    await w.log.rename('synthetic:two', 'y');            // appended while the folder is being read
    open.go(); w.st.gate = null;
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toContain('synthetic:two'); expect(rb).toContain('synthetic:two');
    expect(w.st.reading, 'one read of the folder, not two').toBeLessThanOrEqual(2);
    expect(await w.cs.chats()).toEqual(['synthetic:one', 'synthetic:two']);
  });

  it('a log set aside while the folder is being read is not listed afterwards', async () => {
    const w = await world();
    await w.log.rename('synthetic:one', 'x'); await w.log.rename('synthetic:two', 'y');
    const open = rel(); w.st.gate = open.p; w.st.holdAt = 2;   // both logs are read, then the scan waits
    const a = w.cs.chats();
    await new Promise((r) => setTimeout(r, 30));
    await w.cs.quarantine('synthetic:one');
    open.go(); w.st.gate = null;
    await a;
    expect(await w.cs.chats()).toEqual(['synthetic:two']);
  });

  it('an append that fails after its bytes reached the disk still ends up listed', async () => {
    const w = await world();
    await w.log.rename('synthetic:one', 'x');
    await w.cs.chats();                                   // the list is now kept
    w.st.failSync = true;
    await w.log.rename('synthetic:two', 'y').catch(() => undefined);
    expect(await w.cs.chats()).toContain('synthetic:two');
  });
});
