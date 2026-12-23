// Only an administrator's own program is ever handed to the password box. The disk here is made up, so
// nothing on this computer is run and no administrator rights are involved.
import { describe, it, expect } from 'vitest';
import { findAdminProgram } from '../src/main/admin-program';

type Entry = { uid?: number; mode?: number; link?: string };
/** Every unlisted path is an administrator's own, closed to others. */
function disk(entries: Record<string, Entry | null>) {
  const follow = (p: string): string => entries[p]?.link ?? p;
  const look = (p: string) => { if (entries[p] === null) throw new Error('ENOENT'); };
  return {
    realpath: async (p: string) => { look(p); return follow(p); },
    stat: async (p: string) => { look(p); const e = entries[follow(p)]; return { uid: e?.uid ?? 0, mode: e?.mode ?? 0o755 }; },
  };
}
const find = (entries: Record<string, Entry | null>) => findAdminProgram(['/usr/bin/pm', '/bin/pm'], disk(entries));

describe('findAdminProgram', () => {
  it('takes a system program, and follows a link to what really runs', async () => {
    expect(await find({})).toBe('/usr/bin/pm');
    expect(await find({ '/usr/bin/pm': { link: '/usr/bin/pm5' } })).toBe('/usr/bin/pm5');
  });

  it.each<[string, Record<string, Entry | null>]>([
    ['the person owns it', { '/usr/bin/pm': { uid: 1000 } }],
    ['others can write to it', { '/usr/bin/pm': { mode: 0o757 } }],
    ['a group can write to its folder', { '/usr/bin': { mode: 0o775 } }],
    ['it leads into the person\'s folders', { '/usr/bin/pm': { link: '/home/a/.local/bin/pm' }, '/home/a': { uid: 1000 } }],
    ['a folder above it belongs to the person', { '/usr': { uid: 1000 } }],
  ])('refuses one when %s', async (_why, entries) => {
    expect(await find({ ...entries, '/bin/pm': null })).toBeNull();
  });

  it('tries the next fixed place, and answers null when none exists', async () => {
    expect(await find({ '/usr/bin/pm': null })).toBe('/bin/pm');
    expect(await find({ '/usr/bin/pm': null, '/bin/pm': null })).toBeNull();
  });

  it('refuses a name that is not a full path', async () => {
    expect(await findAdminProgram(['pm'], disk({}))).toBeNull();
  });
});
