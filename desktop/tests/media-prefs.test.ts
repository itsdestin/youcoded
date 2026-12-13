// Media preferences (last maker per kind, voice) — card 267, design §3.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MediaPrefsStore } from '../src/main/media/prefs';

let home: string;
beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'media-prefs-')); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

describe('MediaPrefsStore', () => {
  it('returns defaults when nothing is saved', async () => {
    expect(await new MediaPrefsStore({ homeRoot: home }).get()).toEqual({ v: 1, lastMaker: {}, voice: null });
  });
  it('persists across instances', async () => {
    await new MediaPrefsStore({ homeRoot: home }).update({ lastMaker: { picture: 'google/nano' }, voice: 'alloy' });
    expect(await new MediaPrefsStore({ homeRoot: home }).get()).toMatchObject({ lastMaker: { picture: 'google/nano' }, voice: 'alloy' });
  });
  it('a patch to one kind keeps the others', async () => {
    const s = new MediaPrefsStore({ homeRoot: home });
    await s.update({ lastMaker: { picture: 'a' } });
    await s.update({ lastMaker: { video: 'b' } });
    expect((await s.get()).lastMaker).toEqual({ picture: 'a', video: 'b' });
  });
  it('a corrupt file falls back to defaults (it holds no money) and is replaced on the next save', async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, '{{{');
    const s = new MediaPrefsStore({ homeRoot: home });
    expect(await s.get()).toEqual({ v: 1, lastMaker: {}, voice: null });
    await s.update({ voice: 'v' });
    expect((await s.get()).voice).toBe('v');
  });
});
