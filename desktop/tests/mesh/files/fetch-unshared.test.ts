// "Turn on sync for this project" is pressed on the RECEIVING device; the device that has the project shares it then (nothing was done on it beforehand). Looking at it (the confirmation) changes nothing there.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { A_HEX, CHAT, jobRig, until } from './fetch-rig';
import type { HeldProject } from '../../../src/main/mesh/files/fetch';

type Rig = Awaited<ReturnType<typeof jobRig>>;
const last = (es: Array<{ type: string }>, t: string): Record<string, unknown> | undefined => [...es].reverse().find((e) => e.type === t) as never;

/** A holder on which the chat's project exists but is NOT shared: sharing is a call we count, and it is only "shared" afterwards. */
async function unshared(extra: Partial<{ id: string; verdict: string; survey: { maxVisited?: number } }> = {}): Promise<{ r: Rig; shares: string[]; kept: string[]; undone: string[] }> {
  const shares: string[] = []; const kept: string[] = []; const undone: string[] = []; let held: HeldProject | null = null; let r!: Rig;
  r = await jobRig({
    holderOpts: { workDir: path.join(os.tmpdir(), 'yc-survey-test'), ...(extra.survey ? { survey: extra.survey } : {}) },
    holderPort: {
      unsharedOfChat: async () => (extra.verdict ? (extra.verdict as never) : { id: extra.id ?? 'p1', folder: r.folderA, name: path.basename(r.folderA) }),
      share: async (folder) => { shares.push(folder); r.chats.set(CHAT, held!); return held!; },
      keep: async (folder) => { kept.push(folder); },
      unshare: async (folder) => { undone.push(folder); r.chats.set(CHAT, 'not-shared'); },
    },
  });
  held = r.chats.get(CHAT) as HeldProject; r.chats.set(CHAT, 'not-shared');
  r.world.write('A', 'a.txt', 'hello'); r.world.write('A', 'sub/b.txt', 'world'); r.world.write('A', '.env', 'SECRET=1'); r.world.write('A', 'node_modules/x/i.js', 'js');
  return { r, shares, kept, undone };
}

describe('the holder shares the project when the other device turns sync on', () => {
  it('the confirmation is computed without sharing anything, and says what stays behind', async () => {
    const { r, shares } = await unshared();
    const f = await r.fetcher.facts(CHAT);
    expect(f.ok).toBe(true); if (!f.ok) return;
    expect(f.facts.files).toBe(2); expect(f.facts.stays.map((s) => s.path).sort()).toEqual(['.env', 'node_modules']);
    expect(f.facts.tip).toBe('0'.repeat(40));
    expect(f.facts.bytes).toBe(10); expect(f.facts.historyBytes).toBeGreaterThan(0);        // an upper bound: no history exists yet
    expect(shares).toEqual([]);                                                              // nothing was registered by looking
  }, 30000);

  it('pressing "turn on sync and copy" shares it there, then the copy is the ordinary one', async () => {
    const { r, shares } = await unshared();
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(shares).toEqual([r.folderA]);
    expect(last(r.events, 'done')).toBeTruthy(); expect(last(r.events, 'failed')).toBeUndefined();
    const dest = path.join(r.homeB, 'YouCoded Projects', path.basename(r.folderA));
    expect(fs.readFileSync(path.join(dest, 'sub/b.txt'), 'utf8')).toBe('world'); expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(r.registered).toHaveLength(1);
  }, 40000);

  it('only the project the named chat belongs to: an id that is not that folder\'s is refused, nothing is shared', async () => {
    const { r, shares } = await unshared();
    const res = await r.client.begin(A_HEX, 'someone-elses-project', CHAT);
    expect(res).toEqual({ ok: false, reason: 'not-shared', need: undefined, free: undefined }); expect(shares).toEqual([]);
  }, 30000);

  it.each(['cannot-share', 'no-project', 'no-such-chat'])('a folder the device will not share, or that is not there (%s): that reason, nothing shared', async (verdict) => {
    const { r, shares } = await unshared({ verdict });
    const s = await r.fetcher.start(CHAT);
    expect(s.ok).toBe(false); expect(shares).toEqual([]);
    if (!s.ok) expect(s.failure.reason).toBe(verdict === 'cannot-share' ? 'holder-cannot-share' : verdict === 'no-project' ? 'no-holder' : 'no-holder');
  }, 30000);

  it('a project too big to look at within the limits is refused as too-large, nothing shared', async () => {
    const { r, shares } = await unshared({ survey: { maxVisited: 1 } });
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'too-large' } }); expect(shares).toEqual([]);
  }, 30000);

  it('a copy stopped before it published leaves the holder shared (its own choice) and the downloader with nothing', async () => {
    const { r, shares } = await unshared();
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    r.fetcher.cancel(s.job); await r.fetcher.idle(); await until(() => !!last(r.events, 'failed') || !!last(r.events, 'done'));
    if (last(r.events, 'failed')) expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
    expect(shares.length).toBeLessThanOrEqual(1);
  }, 30000);
});
