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
    expect(await new MediaPrefsStore({ homeRoot: home }).get()).toEqual({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1.75 } });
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
    expect(await s.get()).toEqual({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1.75 } });
    await s.update({ voice: 'v' });
    expect((await s.get()).voice).toBe('v');
  });
  it('the read-aloud voice defaults to none chosen (the device decides), and a patch keeps what it does not name', async () => {
    const s = new MediaPrefsStore({ homeRoot: home });
    expect((await s.get()).readAloud).toEqual({ mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1.75 });
    await s.update({ readAloud: { mode: 'cloud', makerId: 'openai-voice' } });
    await s.update({ readAloud: { voice: 'nova' } });
    expect((await s.get()).readAloud).toEqual({ mode: 'cloud', makerId: 'openai-voice', voice: 'nova', deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1.75 });
  });
  it('ignores a saved read-aloud mode it does not know', async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'surprise', makerId: 5, voice: 'x', basicVoice: 99, deviceVoice: 7 } }));
    expect((await new MediaPrefsStore({ homeRoot: home }).get()).readAloud).toEqual({ mode: null, makerId: null, voice: 'x', deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1.75 });
  });

  it('keeps the three tiers and this device\'s own voice, one change at a time', async () => {
    const s = new MediaPrefsStore({ homeRoot: home });
    await s.update({ readAloud: { mode: 'device', deviceVoice: 'Samantha' } });
    await s.update({ readAloud: { mode: 'basic', basicVoice: '3' } });
    expect((await s.get()).readAloud).toMatchObject({ mode: 'basic', basicVoice: '3', deviceVoice: 'Samantha' });
    await s.update({ readAloud: { mode: 'cloud' } });
    expect((await s.get()).readAloud.mode).toBe('cloud');
  });

  // 2026-12-21: Kokoro was dropped (owner: "i think we should just drop kokoro tbh"). Its saved name, 'builtin', must read as the basic voice with the default speaker (Bella, "1").
  it("reads a saved Kokoro choice (mode 'builtin', builtinVoice 7) as the basic voice with the default speaker, without rewriting the file", async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    const raw = JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'builtin', makerId: null, voice: null, builtinVoice: 7, deviceVoice: 'Samantha' } });
    await fs.writeFile(f, raw);
    const s = new MediaPrefsStore({ homeRoot: home });
    const ra = (await s.get()).readAloud;
    expect(ra).toEqual({ mode: 'basic', makerId: null, voice: null, deviceVoice: 'Samantha', basicVoice: null, basicByLang: {}, speed: 1.75 });
    expect('builtinVoice' in ra).toBe(false);
    expect(await fs.readFile(f, 'utf8')).toBe(raw); // reading never rewrites the saved file
  });

  // 2026-12-20: the YouCoded basic voice is a fourth tier. Older saved choices must keep meaning what they did.
  it('keeps the basic voice and its choice, and a saved file from before it (no basicVoice) still loads with every other choice intact', async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'device', makerId: null, voice: null, deviceVoice: 'Samantha' } }));
    const s = new MediaPrefsStore({ homeRoot: home });
    expect((await s.get()).readAloud).toEqual({ mode: 'device', makerId: null, voice: null, deviceVoice: 'Samantha', basicVoice: null, basicByLang: {}, speed: 1.75 });
    await s.update({ readAloud: { mode: 'basic', basicVoice: '6' } });
    expect((await s.get()).readAloud).toMatchObject({ mode: 'basic', basicVoice: '6', deviceVoice: 'Samantha' });
    await s.update({ readAloud: { basicVoice: 'klingon' } }); // not one of the offered voices
    expect((await s.get()).readAloud.basicVoice).toBeNull();
  });

  // 2026-12-21: the basic voice changed engine (eSpeak NG -> KittenTTS). A choice saved under eSpeak keeps its mode and reads in the default voice.
  it('an old eSpeak voice name (or any unknown value) keeps mode "basic" and reads as the default voice, never as an error', async () => {
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    for (const old of ['en-us', 'gmw/en-GB-scotland', 'en-us+f3', '9', '', 3, null]) {
      await fs.writeFile(f, JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'basic', basicVoice: old } }));
      expect((await new MediaPrefsStore({ homeRoot: home }).get()).readAloud).toMatchObject({ mode: 'basic', basicVoice: null });
    }
  });
  it('keeps talking speed: 1.75 when never set, saved as given, and always held between 0.5 and 3', async () => {
    const s = new MediaPrefsStore({ homeRoot: home });
    expect((await s.get()).readAloud.speed).toBe(1.75);
    await s.update({ readAloud: { speed: 1 } });
    expect((await s.get()).readAloud.speed).toBe(1);
    await s.update({ readAloud: { speed: 10 } });
    expect((await s.get()).readAloud.speed).toBe(3);
    await s.update({ readAloud: { speed: 0.01 } });
    expect((await s.get()).readAloud.speed).toBe(0.5);
    await s.update({ readAloud: { speed: Number.NaN } });
    expect((await s.get()).readAloud.speed).toBe(1.75);
    const f = path.join(home, '.youcoded', 'media-prefs.json');
    await fs.writeFile(f, JSON.stringify({ v: 1, lastMaker: {}, voice: null, readAloud: { mode: 'basic', speed: 'fast' } }));
    expect((await new MediaPrefsStore({ homeRoot: home }).get()).readAloud.speed).toBe(1.75);
  });
});
