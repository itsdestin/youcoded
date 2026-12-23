// Cloud read aloud (src/main/media/read-aloud.ts, design §9): the click is the approval, so there is no money card; the chat's
// spending limit still applies, a reading is ONE charge settled at what was actually spoken, and every request is made once.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MediaLedger } from '../src/main/media/ledger';
import { MediaAsks } from '../src/main/media/ask';
import { MediaRunner } from '../src/main/media/runner';
import { CloudReadAloud, groupSentences } from '../src/main/media/read-aloud';
import { MediaProviderError, MediaAbortError, MediaKeyError } from '../src/main/media/errors';
import type { MediaAskFact } from '../src/shared/media-types';
import type { ProviderConfig } from '../src/shared/provider-types';
import type { ReadAloudSettings } from '../src/shared/tts-types';

let home: string; let ledger: MediaLedger; let asks: MediaAsks; let facts: Array<MediaAskFact | null>;
let rows: Record<string, ProviderConfig[]>; let sound: ReturnType<typeof vi.fn>; let reader: CloudReadAloud;
const S = 'sess1';
const row = (id: string, type: ProviderConfig['type']): ProviderConfig => ({ id, type, label: id, enabled: true });
const settings = (over: Partial<ReadAloudSettings> = {}): ReadAloudSettings => ({ mode: 'cloud', makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1, ...over });
const okSound = (cost = 0.01) => async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'audio/wav', durationSec: 2, costUsd: cost, costComputed: true, approximate: false });
const long = (n: number) => Array.from({ length: n }, (_, i) => `This is sentence number ${i} and it is a fairly ordinary one to read out.`);

function make(over: { idleMs?: number } = {}) {
  const runner = new MediaRunner({
    ledger, asks, chatKeyOf: () => S, prefs: { get: async () => ({ v: 1, lastMaker: {}, voice: null }), update: async () => ({ v: 1, lastMaker: {}, voice: null }) } as any,
    registry: { rowsOfType: (t) => rows[t] ?? [], keyForRow: async (id) => 'key-' + id }, orModels: { get: async () => null },
    session: { fullAutoInput: () => ({ isClaude: false, mode: 'normal', hookMode: null }), humanUserUuid: () => undefined },
    providers: {} as any, writeLabel: async () => ({ labelled: true }), sound: sound as any, homeDir: home,
  });
  return new CloudReadAloud({ runner, ledger, registry: { rowsOfType: (t) => rows[t] ?? [], keyForRow: async (id) => 'key-' + id }, sound: sound as any, chatKeyOf: () => S, idleMs: over.idleMs });
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'read-aloud-'));
  ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null });
  facts = []; asks = new MediaAsks({ publish: (_s, a) => { facts.push(a); } });
  rows = { google: [row('g1', 'google')], openai: [row('o1', 'openai')], openrouter: [], chatgpt: [] };
  sound = vi.fn(okSound()); reader = make();
});
afterEach(async () => { vi.useRealTimers(); await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });
const req = (over: Record<string, unknown> = {}) => ({ readId: 'r1', sessionId: S, sentences: ['Hello there.', 'How are you?'], from: 0, ...over });

describe('groupSentences', () => {
  it('makes the first group small so sound starts quickly, later ones larger, and never splits a sentence', () => {
    const s = long(30);
    const g1 = groupSentences(s, 0);
    expect(g1.from).toBe(0);
    expect(s.slice(g1.from, g1.to + 1).join(' ').length).toBeLessThan(400);
    const g2 = groupSentences(s, g1.to + 1);
    expect(g2.from).toBe(g1.to + 1);
    expect(g2.to - g2.from).toBeGreaterThan(g1.to - g1.from);
  });
  it('always takes at least one sentence, even a very long one', () => {
    expect(groupSentences(['x'.repeat(5000), 'y'], 0)).toEqual({ from: 0, to: 0 });
  });
});

describe('a cloud reading', () => {
  it('hands the sound maker the reading\'s speed, held inside 0.5-3 (1.75, the default, when none)', async () => {
    await reader.speak(req({ readId: 'sp1', speed: 2 } as any), settings());
    expect(sound.mock.calls[0][1]).toMatchObject({ speed: 2 });
    await reader.speak(req({ readId: 'sp2', speed: 99 } as any), settings());
    expect(sound.mock.calls[1][1]).toMatchObject({ speed: 3 });
    await reader.speak(req({ readId: 'sp3' } as any), settings());
    expect(sound.mock.calls[2][1]).toMatchObject({ speed: 1.75 }); // none sent = the default
  });
  it('uses the default voice maker and voice, asks nothing, and returns the sound as base64', async () => {
    const r = await reader.speak(req(), settings());
    expect(r).toMatchObject({ ok: true, via: 'cloud', from: 0, to: 1, done: true });
    expect((r as any).audio.base64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    expect(sound.mock.calls[0][0]).toBe('google');
    expect(sound.mock.calls[0][1]).toMatchObject({ key: 'key-g1', voice: 'Kore', text: 'Hello there. How are you?' });
    expect(facts.filter(Boolean)).toEqual([]); // no money card: the click was the approval
  });

  it('is ONE charge: held while reading, settled at what was really spoken when the last part is served', async () => {
    const sentences = long(40);
    let r: any = await reader.speak(req({ sentences }), settings());
    expect(r.done).toBe(false);
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['sent']);
    let calls = 1;
    while (!r.done) { r = await reader.speak(req({ sentences, from: r.to + 1 }), settings()); calls++; }
    expect(calls).toBeGreaterThan(2);
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']);
    expect(ledger.view(S).spentUsd).toBeCloseTo(0.01 * calls);
  });

  it('Stop settles only what was spoken, not the estimate for the rest', async () => {
    const sentences = long(40);
    const r: any = await reader.speak(req({ sentences }), settings());
    expect(r.done).toBe(false);
    await reader.stop('r1');
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']);
    expect(ledger.view(S).spentUsd).toBeCloseTo(0.01);
  });

  it('honours the chosen maker and voice; an unknown voice falls back to that maker\'s default', async () => {
    await reader.speak(req(), settings({ makerId: 'openai-voice', voice: 'nova' }));
    expect(sound.mock.calls[0][0]).toBe('openai');
    expect(sound.mock.calls[0][1]).toMatchObject({ key: 'key-o1', voice: 'nova' });
    await reader.speak(req({ readId: 'r2' }), settings({ makerId: 'openai-voice', voice: 'nonsense' }));
    expect(sound.mock.calls[1][1].voice).toBe('marin');
  });

  it('with no account for the chosen service uses one that has an account; with none at all says so and charges nothing', async () => {
    rows.google = [];
    await reader.speak(req(), settings());
    expect(sound.mock.calls[0][0]).toBe('openai');
    rows.openai = [];
    const r = await reader.speak(req({ readId: 'r2' }), settings());
    expect(r).toMatchObject({ ok: false, kind: 'no-account' });
    expect(sound).toHaveBeenCalledTimes(1);
  });

  it('OpenRouter reads aloud: used when it is the only account, charged to that account, labelled with the service, voice kept', async () => {
    rows.google = []; rows.openai = []; rows.openrouter = [row('r1', 'openrouter')];
    const r: any = await reader.speak(req(), settings({ makerId: 'openrouter-voice', voice: 'puck' }));
    expect(r).toMatchObject({ ok: true, voiceLabel: 'OpenRouter · Puck' });
    expect(sound.mock.calls[0][0]).toBe('openrouter');
    expect(sound.mock.calls[0][1]).toMatchObject({ key: 'key-r1', model: 'google/gemini-3.8-flash-tts', voice: 'Puck' });
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']);
    expect(await reader.accounts()).toEqual({ 'gemini-voice': false, 'openai-voice': false, 'openrouter-voice': true });
  });
  it('the default stays Google even when OpenRouter is saved too', async () => {
    rows.openrouter = [row('r1', 'openrouter')];
    await reader.speak(req(), settings());
    expect(sound.mock.calls[0][0]).toBe('google');
  });
  it('the no-account message names all three services', async () => {
    rows.google = []; rows.openai = []; rows.openrouter = [];
    const r: any = await reader.speak(req(), settings());
    expect(r.error).toBe('No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.');
  });

  it('over the chat\'s limit shows the limit card; Stop on it reads nothing and charges nothing', async () => {
    await ledger.init();
    const sentences = long(12);
    // fill the limit: five dollars spent
    const c = await ledger.reserve(S, 4.999, 'g1'); if (!c.ok) throw new Error('setup'); await ledger.markSent(S, c.chargeId); await ledger.settle(S, c.chargeId, 4.999);
    const p = reader.speak(req({ sentences }), settings());
    await vi.waitFor(() => expect(asks.openAskId(S)).toBeTruthy());
    expect(facts.filter(Boolean).at(-1)).toMatchObject({ kind: 'limit', media: 'sound' });
    asks.answer({ askId: asks.openAskId(S)!, choice: 'decline' } as any);
    expect(await p).toMatchObject({ ok: false, kind: 'limit' });
    expect(sound).not.toHaveBeenCalled();
    expect(ledger.view(S).charges.filter((x) => x.state === 'reserved' || x.state === 'sent')).toEqual([]);
  });

  it('Stop pressed while the limit card is open clears the card and reads and charges nothing', async () => {
    await ledger.init();
    const c = await ledger.reserve(S, 4.999, 'g1'); if (!c.ok) throw new Error('setup'); await ledger.markSent(S, c.chargeId); await ledger.settle(S, c.chargeId, 4.999);
    const p = reader.speak(req({ sentences: long(12) }), settings());
    await vi.waitFor(() => expect(asks.openAskId(S)).toBeTruthy());
    await reader.stop('r1');
    expect(await p).toMatchObject({ ok: false, kind: 'stopped' });
    expect(asks.openAskId(S)).toBeFalsy(); // the card is gone
    expect(sound).not.toHaveBeenCalled();
    expect(ledger.view(S).charges.filter((x) => x.state === 'reserved' || x.state === 'sent')).toEqual([]);
  });

  it('a refusal on the first part releases the charge', async () => {
    sound.mockRejectedValue(new MediaProviderError('refused', 'The request was refused.', 'HTTP 400'));
    const r = await reader.speak(req(), settings());
    expect(r).toMatchObject({ ok: false, kind: 'failed' });
    // a released charge leaves the record altogether: nothing is held and nothing is spent
    expect(ledger.view(S).charges).toEqual([]);
    expect(ledger.view(S).spentUsd).toBe(0);
  });

  it('a rejected key or an empty account says where to fix it', async () => {
    sound.mockRejectedValueOnce(new MediaKeyError('OpenAI', 'HTTP 401'));
    expect(await reader.speak(req(), settings())).toMatchObject({ ok: false, help: 'providers', error: "OpenAI didn't accept your key. Nothing was charged." });
    sound.mockRejectedValueOnce(new MediaProviderError('out-of-credit', 'OpenRouter is out of credit.', 'HTTP 402', 'https://openrouter.ai/settings/credits'));
    expect(await reader.speak(req({ readId: 'r2' }), settings())).toMatchObject({ help: { billingUrl: 'https://openrouter.ai/settings/credits' } });
    rows.google = []; rows.openai = []; rows.openrouter = [];
    expect(await reader.speak(req({ readId: 'r3' }), settings())).toMatchObject({ kind: 'no-account', help: 'providers' });
  });

  it('a failure after some was spoken settles what was spoken and says so', async () => {
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    sound.mockRejectedValue(new MediaProviderError('busy', 'Google is busy right now.', 'HTTP 429'));
    const r: any = await reader.speak(req({ sentences, from: first.to + 1 }), settings());
    expect(r).toMatchObject({ ok: false, kind: 'failed' });
    expect(r.error).toContain('Google is busy');
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']);
    expect(ledger.view(S).spentUsd).toBeCloseTo(0.01);
  });

  it('the setting card\'s sample is charged to no chat and shows no card', async () => {
    const r = await reader.speak({ readId: 's1', sentences: ['This is how I will sound.'], from: 0, sample: { makerId: 'openai-voice', voice: 'onyx' } }, settings());
    expect(r).toMatchObject({ ok: true, via: 'cloud', done: true });
    expect(sound.mock.calls[0][1]).toMatchObject({ voice: 'onyx', key: 'key-o1' });
    expect(ledger.view(S).charges).toEqual([]);
    expect(facts.filter(Boolean)).toEqual([]);
  });

  it('a reading nobody comes back for is settled by itself, so a closed phone cannot hold the limit forever', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reader = make({ idleMs: 1000 });
    const r: any = await reader.speak(req({ sentences: long(40) }), settings());
    expect(r.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    // the file write behind the settling runs on the real clock, so wait on the record itself
    await vi.waitFor(() => expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']));
  });
});

describe('a paused cloud reading survives any pause length', () => {
  it('pause past idleMs, then Play: the next part is asked for and the reading carries on (no "already read")', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reader = make({ idleMs: 1000 });
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    expect(first.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1500); // the person paused for longer than the idle time
    await vi.waitFor(() => expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']));
    const next: any = await reader.speak(req({ sentences, from: first.to + 1 }), settings());
    expect(next).toMatchObject({ ok: true, from: first.to + 1 });
    // the first stretch is settled once; the continuation is its own charge, never the same one twice
    expect(ledger.view(S).charges.length).toBe(2);
    expect(sound).toHaveBeenCalledTimes(2);
  });
  it('a pause of an hour still resumes: the place is not forgotten on the clock', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    reader = make({ idleMs: 1000 });
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await vi.waitFor(() => expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']));
    expect(await reader.speak(req({ sentences, from: first.to + 1 }), settings())).toMatchObject({ ok: true, from: first.to + 1 });
  });
  it('a Play that is declined at the limit card can be tried again: the place is kept until a resume really starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reader = make({ idleMs: 1000 });
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']));
    // fill the limit so the resume meets the limit card, and decline it
    const c = await ledger.reserve(S, 4.985, 'g1'); if (!c.ok) throw new Error('setup'); await ledger.markSent(S, c.chargeId); await ledger.settle(S, c.chargeId, 4.985);
    const p = reader.speak(req({ sentences, from: first.to + 1 }), settings());
    await vi.waitFor(() => expect(asks.openAskId(S)).toBeTruthy());
    asks.answer({ askId: asks.openAskId(S)!, choice: 'decline' } as any);
    expect(await p).toMatchObject({ ok: false, kind: 'limit' });
    // the person frees room and presses Play again: it is NOT "already read"
    const again: any = await (async () => { await ledger.setLimit(S, 50, ledger.limitOptions(S)).catch(() => {}); return reader.speak(req({ sentences, from: first.to + 1 }), settings()); })();
    expect(again.error ?? '').not.toMatch(/already read/);
  });
  it('only the place the ended reading stopped at may continue; any other part-way start is still refused', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reader = make({ idleMs: 1000 });
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']));
    const bad: any = await reader.speak(req({ sentences, from: first.to + 3 }), settings());
    expect(bad.ok).toBe(false);
    expect(sound).toHaveBeenCalledTimes(1);
  });
});

describe('a cloud reading part that the service never answers', () => {
  it('says the service did not answer in 5 minutes and that it may have been charged (not stopped)', async () => {
    sound.mockRejectedValueOnce(new MediaAbortError(true, true));
    const r: any = await reader.speak(req(), settings());
    expect(r).toMatchObject({ ok: false, kind: 'failed' });
    expect(r.error).toMatch(/did not answer within 5 minutes/); expect(r.error).toMatch(/may have been charged/i); expect(r.error).not.toMatch(/stopped|cancel/i);
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['unconfirmed']);
  });
});

describe('a cloud reading that is stopped, replayed or raced', () => {
  const deferred = () => { let res!: (v: any) => void; const p = new Promise<any>((r) => { res = r; }); return { p, res }; };

  it('Stop pressed while the reading is still being set up never makes a paid request, and the held charge is let go', async () => {
    const pending = reader.speak(req(), settings());
    await reader.stop('r1'); // before the first await of the set-up has finished
    const r: any = await pending;
    expect(r).toMatchObject({ ok: false, kind: 'stopped' });
    expect(sound).not.toHaveBeenCalled();
    expect(ledger.view(S).charges).toEqual([]);
  });

  it('a request that arrives for a reading already stopped is refused without paying', async () => {
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    await reader.stop('r1');
    const r: any = await reader.speak(req({ sentences, from: first.to + 1 }), settings());
    expect(r).toMatchObject({ ok: false, kind: 'stopped' });
    expect(sound).toHaveBeenCalledTimes(1);
  });

  it('a second request while the first is still being made is refused, so one reading never pays twice at once', async () => {
    const sentences = long(40);
    const gate = deferred();
    sound.mockImplementationOnce(async () => gate.p);
    const first = reader.speak(req({ sentences }), settings());
    await vi.waitFor(() => expect(sound).toHaveBeenCalledTimes(1));
    const second: any = await reader.speak(req({ sentences, from: 0 }), settings());
    expect(second.ok).toBe(false);
    expect(sound).toHaveBeenCalledTimes(1);
    gate.res({ bytes: new Uint8Array([1]), mime: 'audio/wav', durationSec: 1, costUsd: 0.01, costComputed: true, approximate: false });
    expect(await first).toMatchObject({ ok: true });
  });

  it('asking again for a part already served (a replayed from) is refused and pays nothing', async () => {
    const sentences = long(40);
    await reader.speak(req({ sentences }), settings());
    const again: any = await reader.speak(req({ sentences, from: 0 }), settings());
    expect(again.ok).toBe(false);
    expect(sound).toHaveBeenCalledTimes(1);
  });

  it('a reading cannot start part-way through: the first request must be from the start', async () => {
    const r: any = await reader.speak(req({ sentences: long(10), from: 5 }), settings());
    expect(r.ok).toBe(false);
    expect(sound).not.toHaveBeenCalled();
    expect(ledger.view(S).charges).toEqual([]);
  });

  it('spending stops at the reserved estimate plus one part', async () => {
    const sentences = long(40);
    sound.mockImplementation(async () => ({ bytes: new Uint8Array([1]), mime: 'audio/wav', durationSec: 1, costUsd: 5, costComputed: true, approximate: false }));
    const first: any = await reader.speak(req({ sentences }), settings());
    const r: any = await reader.speak(req({ sentences, from: first.to + 1 }), settings());
    expect(r.ok).toBe(false);
    expect(sound).toHaveBeenCalledTimes(1);
  });

  it('a part that fails in a way that may have been billed is counted as "may have been charged" beside what was already paid', async () => {
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    sound.mockRejectedValue(new MediaProviderError('unknown', 'Google had a problem.', 'HTTP 503'));
    const r: any = await reader.speak(req({ sentences, from: first.to + 1 }), settings());
    expect(r.ok).toBe(false);
    expect(ledger.view(S).charges.map((c) => c.state).sort()).toEqual(['settled', 'unconfirmed']);
  });

  it('a part the service plainly refused adds nothing beside what was already paid', async () => {
    const sentences = long(40);
    const first: any = await reader.speak(req({ sentences }), settings());
    sound.mockRejectedValue(new MediaProviderError('unknown', 'Google rejected it.', 'HTTP 400'));
    await reader.speak(req({ sentences, from: first.to + 1 }), settings());
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['settled']);
  });
});

describe('the page asks for a cloud reading the way the channel and the reader expect (store, tts:speak, CloudReadAloud together)', () => {
  it('a message read from the page with a cloud voice reaches the service with the chat it was read in, and is charged to that chat', async () => {
    const { createReadAloudStore } = await import('../src/renderer/components/read-aloud/store');
    const { ttsChannels } = await import('../src/main/ipc/tts');
    const { installMediaSupport } = await import('../src/main/media/service');
    installMediaSupport({ prefs: { get: async () => ({ readAloud: settings() }) }, readAloud: reader } as any);
    const speak = ttsChannels.find((c) => c.name === 'tts:speak')!;
    const status = { settings: settings(), basic: null, cloud: { ready: true, makerLabel: 'x', service: 'Google', voice: 'Kore' }, makers: [] };
    let handler: (e: any) => void = () => {};
    const scheduled: Array<() => void> = [];
    const bridge: any = {
      status: async () => status, download: async () => ({ ok: true }), stop: async () => ({ ok: true }), ack: () => {},
      onEvent: (cb: any) => { handler = cb; return () => {}; },
      // the real channel handler, called the way the phone's door would
      speak: (r: any) => speak.handler(r, { door: 'remote' } as any),
    };
    const store = createReadAloudStore({ device: { status: async () => ({ available: false, voices: [] }), speak: async () => ({ ok: false as const, error: 'x' }), stop: async () => {}, prime() {}, onEvent: () => () => {} }, prefs: { get: async () => settings() }, bridge, player: { schedule: async (_b: any, onEnd: () => void, onNearEnd?: () => void) => { scheduled.push(onEnd); void onNearEnd; }, pause() {}, resume() {}, stop() {} } as any });
    await store.start('m1', long(40).join(' '), S);
    await vi.waitFor(() => expect(sound).toHaveBeenCalledTimes(1));
    expect(store.get().phase).toBe('reading');
    expect(ledger.view(S).charges.map((c) => c.state)).toEqual(['sent']);
    handler({ type: 'readiness', state: { state: 'ready' } });
    await store.stop();
    installMediaSupport(null);
  });
});
