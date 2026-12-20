// tts:speak / tts:status by tier (card 267, read-aloud tiers): the page SAYS which backend voice a reading is for; the backend never guesses.
// A reading is paid only when the request says cloud; the built-in voice only runs for the computer's own window.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const builtinSpeak = vi.fn(async () => ({ ok: true as const, via: 'builtin' as const }));
const basicSpeak = vi.fn(async () => ({ ok: true as const, via: 'builtin' as const }));
const download = vi.fn(async () => ({ ok: true }));
const basicDownload = vi.fn(async () => ({ ok: true }));
// WHY two fakes: the page's request names which voice (Kokoro or the YouCoded basic voice) a reading, download or status is for.
vi.mock('../src/main/voice/tts-handlers', () => ({
  getTtsService: (kind?: string) => kind === 'basic'
    ? { speak: basicSpeak, stop: vi.fn(), builtinState: () => ({ state: 'needs-download', sizeMb: 13 }), download: basicDownload, remove: vi.fn(), ack: vi.fn() }
    : { speak: builtinSpeak, stop: vi.fn(), builtinState: () => ({ state: 'ready' }), download, remove: vi.fn(), ack: vi.fn() },
  basicDefaultsToThisComputer: () => true,
}));

import { ttsChannels } from '../src/main/ipc/tts';
import { installMediaSupport } from '../src/main/media/service';

const channel = (n: string) => ttsChannels.find((c) => c.name === n)!;
const cloudSpeak = vi.fn(async () => ({ ok: true as const, via: 'cloud' as const, audio: { mime: 'audio/wav', base64: '' }, from: 0, to: 0, done: true, voiceLabel: 'x' }));
const req = (over: Record<string, unknown> = {}) => ({ readId: 'r1', sentences: ['Hi.'], from: 0, ...over });
const desktop = { door: 'desktop', windowId: 4 } as any;
const phone = { door: 'remote' } as any;

beforeEach(() => {
  builtinSpeak.mockClear(); cloudSpeak.mockClear(); basicSpeak.mockClear(); download.mockClear(); basicDownload.mockClear();
  installMediaSupport({
    prefs: { get: async () => ({ readAloud: { mode: 'cloud', makerId: null, voice: null, builtinVoice: null, deviceVoice: null } }) },
    readAloud: { speak: cloudSpeak, stop: async () => {}, accounts: async () => ({}), choose: async () => null },
  } as any);
});
afterEach(() => installMediaSupport(null));

describe('tts:speak picks the backend voice from the request, not from a saved setting', () => {
  it('tier "builtin" reaches the built-in voice on the computer, even when the saved setting says cloud (the setting is per device now)', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'builtin', builtinVoice: 9 }), desktop);
    expect(r).toEqual({ ok: true, via: 'builtin' });
    expect(builtinSpeak).toHaveBeenCalledWith(4, expect.objectContaining({ builtinVoice: 9 }));
    expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('tier "builtin" from a phone or browser is refused in plain words, and costs nothing', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'builtin' }), phone);
    expect(r.ok).toBe(false); expect(r.error).toMatch(/only runs on the computer/i);
    expect(builtinSpeak).not.toHaveBeenCalled(); expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('tier "cloud" reads with the cloud voice, from either door', async () => {
    await channel('tts:speak').handler(req({ tier: 'cloud' }), desktop);
    await channel('tts:speak').handler(req({ tier: 'cloud' }), phone);
    expect(cloudSpeak).toHaveBeenCalledTimes(2);
    expect(builtinSpeak).not.toHaveBeenCalled();
  });
  it('a request that names no tier is never charged: it is refused', async () => {
    for (const ctx of [desktop, phone]) {
      const r: any = await channel('tts:speak').handler(req(), ctx);
      expect(r.ok).toBe(false);
    }
    expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('the setting card\'s sample is always the cloud voice (it names its own service and voice)', async () => {
    await channel('tts:speak').handler(req({ sample: { makerId: 'openai-voice', voice: 'nova' } }), desktop);
    expect(cloudSpeak).toHaveBeenCalledTimes(1);
  });
});

describe('tts:status', () => {
  it('says the built-in voice exists only for the computer\'s own window, and carries no route (the page decides)', async () => {
    const d: any = await channel('tts:status').handler(undefined, desktop);
    const p: any = await channel('tts:status').handler(undefined, phone);
    expect(d.builtin).toEqual({ state: 'ready' });
    expect(p.builtin).toBeNull();
    expect('route' in d).toBe(false);
  });
});

describe('the YouCoded basic voice on the channels', () => {
  it('tier "basic" reaches the basic voice (never Kokoro) on the computer, with its voice name', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'basic', basicVoice: 'gmw/en' }), desktop);
    expect(r).toEqual({ ok: true, via: 'builtin' });
    expect(basicSpeak).toHaveBeenCalledWith(4, expect.objectContaining({ basicVoice: 'gmw/en' }));
    expect(builtinSpeak).not.toHaveBeenCalled(); expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('tier "basic" from a phone or browser is refused in plain words', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'basic' }), phone);
    expect(r.ok).toBe(false); expect(r.error).toMatch(/only runs on the computer/i);
    expect(basicSpeak).not.toHaveBeenCalled();
  });
  it('status carries the basic voice\'s own state, and which voice a never-chosen computer reads with', async () => {
    const d: any = await channel('tts:status').handler(undefined, desktop);
    const p: any = await channel('tts:status').handler(undefined, phone);
    expect(d.basic).toEqual({ state: 'needs-download', sizeMb: 13 });
    expect(d.defaultTier).toBe('basic');
    expect(p.basic).toBeNull();
    expect(p.defaultTier).toBe('device'); // a phone's own voice, always
  });
  it('download goes to the voice named, and to Kokoro when none is named (what the call meant before the basic voice)', async () => {
    await channel('tts:download').handler({ engine: 'basic' }, desktop);
    expect(basicDownload).toHaveBeenCalledWith(4);
    await channel('tts:download').handler(undefined, desktop);
    expect(download).toHaveBeenCalledWith(4);
  });
});
