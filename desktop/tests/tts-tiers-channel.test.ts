// tts:speak / tts:status by tier (card 267, read-aloud tiers): the page SAYS which backend voice a reading is for; the backend never guesses.
// A reading is paid only when the request says cloud; the basic voice only runs for the computer's own window.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const basicSpeak = vi.fn(async () => ({ ok: true as const, via: 'builtin' as const }));
const basicDownload = vi.fn(async () => ({ ok: true }));
const basicAck = vi.fn();
// One fake voice service: the YouCoded basic voice is the only downloadable voice (Kokoro was dropped 2026-12-21).
vi.mock('../src/main/voice/tts-handlers', () => ({
  getTtsService: () => ({ speak: basicSpeak, stop: vi.fn(), voiceState: () => ({ state: 'needs-download', sizeMb: 64 }), download: basicDownload, ack: basicAck }),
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
  cloudSpeak.mockClear(); basicSpeak.mockClear(); basicDownload.mockClear();
  installMediaSupport({
    prefs: { get: async () => ({ readAloud: { mode: 'cloud', makerId: null, voice: null, deviceVoice: null } }) },
    readAloud: { speak: cloudSpeak, stop: async () => {}, accounts: async () => ({}), choose: async () => null },
  } as any);
});
afterEach(() => installMediaSupport(null));

describe('tts:speak picks the backend voice from the request, not from a saved setting', () => {
  it('tier "basic" reaches the basic voice on the computer, even when the saved setting says cloud (the setting is per device now)', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'basic', basicVoice: '6' }), desktop);
    expect(r).toEqual({ ok: true, via: 'builtin' });
    expect(basicSpeak).toHaveBeenCalledWith(4, expect.objectContaining({ basicVoice: '6' }));
    expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('tier "basic" from a phone or browser is refused in plain words, and costs nothing', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'basic' }), phone);
    expect(r.ok).toBe(false); expect(r.error).toMatch(/only runs on the computer/i);
    expect(basicSpeak).not.toHaveBeenCalled(); expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('the dropped tier "builtin" (Kokoro) is refused, never reads and never charges', async () => {
    const r: any = await channel('tts:speak').handler(req({ tier: 'builtin' }), desktop);
    expect(r.ok).toBe(false);
    expect(basicSpeak).not.toHaveBeenCalled(); expect(cloudSpeak).not.toHaveBeenCalled();
  });
  it('tier "cloud" reads with the cloud voice, from either door', async () => {
    await channel('tts:speak').handler(req({ tier: 'cloud' }), desktop);
    await channel('tts:speak').handler(req({ tier: 'cloud' }), phone);
    expect(cloudSpeak).toHaveBeenCalledTimes(2);
    expect(basicSpeak).not.toHaveBeenCalled();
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
  it('says the basic voice exists only for the computer\'s own window, carries no route (the page decides) and no Kokoro entry', async () => {
    const d: any = await channel('tts:status').handler(undefined, desktop);
    const p: any = await channel('tts:status').handler(undefined, phone);
    expect(d.basic).toEqual({ state: 'needs-download', sizeMb: 64 });
    expect(p.basic).toBeNull();
    expect('builtin' in d).toBe(false);
    expect('route' in d).toBe(false);
    expect(d.defaultTier).toBe('basic');
    expect(p.defaultTier).toBe('device'); // a phone's own voice, always
  });
});

describe('the YouCoded basic voice download', () => {
  it('goes to the basic voice, whether or not an old caller still names an engine', async () => {
    await channel('tts:download').handler({ engine: 'basic' }, desktop);
    await channel('tts:download').handler(undefined, desktop);
    expect(basicDownload).toHaveBeenCalledTimes(2);
    expect(basicDownload).toHaveBeenCalledWith(4, 'en');
    await channel('tts:download').handler({ lang: 'es' }, desktop);
    expect(basicDownload).toHaveBeenLastCalledWith(4, 'es');
    await channel('tts:download').handler({ lang: '../x' }, desktop); // not a language we offer
    expect(basicDownload).toHaveBeenLastCalledWith(4, 'en');
  });
});

// WHY (2026-12-21): with two voice services, tts:ack went to the Kokoro service while the reading ran in the basic one, so the basic voice made
// its first three pieces, never heard they had played, and froze (the owner: "freezing after a few sentences"). The page's "played" message must
// reach the very service the reading was started in.
describe('tts:ack reaches the voice that is reading', () => {
  it('an ack from the reading window goes to the same service tts:speak started the reading in', async () => {
    basicAck.mockClear();
    await channel('tts:speak').handler(req({ tier: 'basic' }), desktop);
    channel('tts:ack').handler({ readId: 'r1', seq: 0 }, desktop);
    expect(basicAck).toHaveBeenCalledWith(4, 'r1', 0);
  });
});
