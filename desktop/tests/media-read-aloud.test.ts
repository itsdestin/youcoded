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
import { MediaProviderError } from '../src/main/media/errors';
import type { MediaAskFact } from '../src/shared/media-types';
import type { ProviderConfig } from '../src/shared/provider-types';
import type { ReadAloudSettings } from '../src/shared/tts-types';

let home: string; let ledger: MediaLedger; let asks: MediaAsks; let facts: Array<MediaAskFact | null>;
let rows: Record<string, ProviderConfig[]>; let sound: ReturnType<typeof vi.fn>; let reader: CloudReadAloud;
const S = 'sess1';
const row = (id: string, type: ProviderConfig['type']): ProviderConfig => ({ id, type, label: id, enabled: true });
const settings = (over: Partial<ReadAloudSettings> = {}): ReadAloudSettings => ({ mode: 'cloud', makerId: null, voice: null, ...over });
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

  it('a refusal on the first part releases the charge', async () => {
    sound.mockRejectedValue(new MediaProviderError('refused', 'The request was refused.', 'HTTP 400'));
    const r = await reader.speak(req(), settings());
    expect(r).toMatchObject({ ok: false, kind: 'failed' });
    // a released charge leaves the record altogether: nothing is held and nothing is spent
    expect(ledger.view(S).charges).toEqual([]);
    expect(ledger.view(S).spentUsd).toBe(0);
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
