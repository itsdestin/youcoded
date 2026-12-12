// A project's history is changed by one thing at a time: the older sync's garbage collection (which also packs the references) used to run beside a snapshot, and the snapshot's commit then failed
// with "cannot lock ref 'HEAD'". It now waits in the project's own queue.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });

describe('garbage collection and snapshots of one project', () => {
  it('never overlap: a collection asked for during a round waits for the round, and a round asked for during a collection waits for it', async () => {
    W = serviceWorld(['A'], { files: true });
    const A = await W.boot('A'); await A.svc.createSet();
    const root = path.join(tmp('files-A-'), 'work'); fs.mkdirSync(root, { recursive: true });
    const p = await A.svc.registerProject({ id: 'project:p1', kind: 'project', root }, 'p1');
    fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
    let active = 0; let overlap = false;
    const wrap = <T extends object>(o: T, k: keyof T): void => { const real = (o[k] as unknown as (...a: unknown[]) => Promise<unknown>).bind(o); vi.spyOn(o, k as never).mockImplementation((async (...a: unknown[]) => { if (++active > 1) overlap = true; try { await new Promise<void>((r) => setImmediate(r)); return await real(...a); } finally { active--; } }) as never); };
    wrap(p.inner, 'push'); wrap(p.inner, 'maybeGc');
    for (let i = 0; i < 5; i++) {
      fs.appendFileSync(path.join(root, 'a.txt'), `line ${i}\n`);
      await Promise.all([p.pump(), p.gcLocked(), p.pump(), p.gcLocked()]);
    }
    expect(overlap).toBe(false);
  }, 120_000);
});
