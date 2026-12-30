// One write is refused for a moment (another program holds the file) while the thing it records has already happened, or while something is only being read.
import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { cc } from '../../../../tests/mesh/support/store/fixtures';
import { CHAT, V, openWith, tmpRoot } from '../../../../tests/mesh/support/store/testkit';
import { ChatStore } from './store';
import { realFs, type Fs } from './fsio';

const entry = (i: number) => { const body = Buffer.from(`ctl ${i}`); return { id: createHash('sha256').update(body).digest('hex'), chat: CHAT, seen: [] as string[], body }; };
/** The real disk, except that creating a file whose name matches is refused while `on`. */
const refusing = (name: RegExp, on: () => boolean): Fs => ({ ...realFs, open: async (p: string, o: { create: boolean }) => { if (on() && o.create && name.test(p)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return realFs.open(p, o); } });
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });
const root = async (): Promise<string> => { const t = await tmpRoot('mesh-refused-'); cleanups.push(t.cleanup); return t.dir; };

describe('a refused write of something only kept beside the data', () => {
  it('a hand-over record that is on disk is reported as kept, though the note of how many there are could not be written', async () => {
    const dir = await root(); let on = false;
    const s = await ChatStore.open(dir, { fs: refusing(/anchor/, () => on) });
    await s.appendControl(entry(1)); on = true;
    expect(await s.appendControl(entry(2))).toBe('ok');
    on = false; await s.appendControl(entry(3)); await s.close();
    const again = await ChatStore.open(dir);
    expect(await again.controlLog(CHAT)).toHaveLength(3);
    expect(await again.controlDamage(CHAT)).toEqual([]);
    await again.close();
  });
  it('the record reads while that note cannot be written', async () => {
    const dir = await root(); let on = false;
    const s = await ChatStore.open(dir, { fs: refusing(/anchor/, () => on) });
    on = true; await s.appendControl(entry(1)); await s.close();
    const again = await ChatStore.open(dir, { fs: refusing(/anchor/, () => true) });
    expect(await again.controlLog(CHAT)).toHaveLength(1);
    await again.close();
  });
  it('a chat reads while the mark of how far it has been checked cannot be written', async () => {
    const dir = await root();
    const w = await openWith(dir, V(1)); await w.append(V(1), 0, 0, [cc.user('one'), cc.user('two')]); await w.close();
    const s = await ChatStore.open(dir, { fs: refusing(/scrub\.json/, () => true) });
    expect((await s.head(V(1))).lines).toBe(2);
    await s.close();
  });
});
