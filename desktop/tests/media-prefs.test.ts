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
    expect(await new MediaPrefsStore({ homeRoot: home }).get()).toEqual({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: null, makerId: null, voice: null, builtinVoice: null, deviceVoice: null, basicVoice: null } });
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
    expect(await s.get()).toEqual({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: null, makerId: null, voice: null, builtinVoice: null, deviceVoice: null, basicVoice: null } });
    await s.update({ voice: 'v' });
    expect((await s.get()).voice).toBe('v');
  });
  it('the read-aloud voice defaults to the free built-in one, and a patch keeps what it does not name', async () => {
    const s = new MediaPrefsStore({ homeRoot: home });
    expect((await s.get()).readAloud).toEqual({ mode: null, makerId: null, voice: null, builtinVoice: null, deviceVoice: null, basicVoice: null });
    await s.update({ readAloud: { mode: 'cloud', makerId: 'openai-voice' } });
    await s.update({ readAloud: { voice: 'nova' } });
    expect((await s.get()).readAloud).toEqual({ mode: 'cloud', makerId: 'openai-voice', voice: 'nova', builtinVoice: null, deviceVoice: null, basicVoice: null });
  });
  it('ignores a saved read-aloud mode it does not know', async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'surprise', makerId: 5, voice: 'x', builtinVoice: 99, deviceVoice: 7 } }));
    expect((await new MediaPrefsStore({ homeRoot: home }).get()).readAloud).toEqual({ mode: null, makerId: null, voice: 'x', builtinVoice: null, deviceVoice: null, basicVoice: null });
  });

  it('keeps the three tiers, the built-in speaker (0..10) and this device\'s own voice, one change at a time', async () => {
    const s = new MediaPrefsStore({ homeRoot: home });
    await s.update({ readAloud: { mode: 'device', deviceVoice: 'Samantha' } });
    await s.update({ readAloud: { builtinVoice: 9 } });
    expect((await s.get()).readAloud).toMatchObject({ mode: 'device', builtinVoice: 9, deviceVoice: 'Samantha' });
    await s.update({ readAloud: { mode: 'builtin' } });
    expect((await s.get()).readAloud.mode).toBe('builtin');
    await s.update({ readAloud: { builtinVoice: 11 } }); // not one of the eleven
    expect((await s.get()).readAloud.builtinVoice).toBeNull();
  });

  // 2026-12-20: the YouCoded basic voice is a fourth tier. Older saved choices must keep meaning what they did.
  it('keeps the basic voice and its choice, and a saved file from before it (no basicVoice) still loads with every other choice intact', async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'builtin', makerId: null, voice: null, builtinVoice: 7, deviceVoice: 'Samantha' } }));
    const s = new MediaPrefsStore({ homeRoot: home });
    expect((await s.get()).readAloud).toEqual({ mode: 'builtin', makerId: null, voice: null, builtinVoice: 7, deviceVoice: 'Samantha', basicVoice: null });
    await s.update({ readAloud: { mode: 'basic', basicVoice: 'gmw/en' } });
    expect((await s.get()).readAloud).toMatchObject({ mode: 'basic', basicVoice: 'gmw/en', builtinVoice: 7, deviceVoice: 'Samantha' });
    await s.update({ readAloud: { basicVoice: 'klingon' } }); // not one of the offered voices
    expect((await s.get()).readAloud.basicVoice).toBeNull();
  });
});
