// The media runner (card 267 task 4): reserve, card, paid call, save, settle — with fake providers and no network.
import { localDay } from '../src/main/media/format';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MediaLedger } from '../src/main/media/ledger';
import { MediaAsks } from '../src/main/media/ask';
import { MediaRunner, FULL_AUTO_BOUNCE, isMediaFullAuto, type MediaRunnerDeps, type FullAutoInput } from '../src/main/media/runner';
import { MediaAbortError, MediaProviderError, MediaKeyError } from '../src/main/media/errors';
import type { MediaAskFact } from '../src/shared/media-types';
import type { ProviderConfig } from '../src/shared/provider-types';
import { pngBytes } from './media-image-fixtures';
import { parseMediaLine } from '../src/shared/media-outcome';

let home: string; let cwd: string;
let ledger: MediaLedger; let asks: MediaAsks;
let facts: Array<MediaAskFact | null>;
let providers: { google: any; openai: any; openrouter: any };
let rows: Record<string, ProviderConfig[]>;
let auto: FullAutoInput; let human: string | undefined;
let labels: any[];
let runner: MediaRunner;
let chatKey: string | null;

/** Each step writes to disk, and a shared machine's disk can stall for several seconds. */
const CARD_WAIT_MS = 20_000;
vi.setConfig({ testTimeout: 45_000 });
const S = 'sess1';
const row = (id: string, type: ProviderConfig['type'], label = id): ProviderConfig => ({ id, type, label, enabled: true });
const okPicture = (cost?: number) => async () => ({ bytes: pngBytes(1024, 1024), mime: 'image/png', width: 1024, height: 1024, costUsd: cost, costComputed: cost === undefined });

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'media-runner-'));
  cwd = path.join(home, 'project'); await fs.mkdir(cwd);
  vi.useRealTimers();
  ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null });
  facts = [];
  asks = new MediaAsks({ publish: (_s, a) => { facts.push(a); } });
  providers = { google: { makePicture: vi.fn(okPicture(0.04)) }, openai: { makePicture: vi.fn(okPicture(0.07)) }, openrouter: { makePicture: vi.fn(okPicture(0.05)) } };
  rows = { google: [row('g1', 'google', 'Google key')], openai: [], openrouter: [], chatgpt: [] };
  auto = { isClaude: false, mode: 'normal', hookMode: null }; human = undefined; labels = []; chatKey = S;
  runner = makeRunner();
});
afterEach(async () => { vi.useRealTimers(); await fs.rm(home, { recursive: true, force: true }); });

function makeRunner(over: Partial<MediaRunnerDeps> = {}): MediaRunner {
  return new MediaRunner({
    ledger, asks, chatKeyOf: () => chatKey,
    prefs: { get: async () => ({ v: 1, lastMaker: {}, voice: null }), update: async () => ({ v: 1, lastMaker: {}, voice: null }) } as any,
    registry: { rowsOfType: (t) => rows[t] ?? [], keyForRow: async (id) => (id.startsWith('nokey') ? undefined : 'key-' + id) },
    orModels: { get: async () => null },
    session: { fullAutoInput: () => auto, humanUserUuid: () => human },
    providers, writeLabel: async (f, k, info) => { labels.push({ f, k, info }); return { labelled: true }; },
    homeDir: home, now: () => new Date('2026-12-13T10:00:00'), ...over,
  });
}
const call = (args: Record<string, unknown> = { prompt: 'a red cat' }, over: Record<string, unknown> = {}) =>
  runner.run({ sessionId: S, tool: 'make_picture', args, cwd, ...over } as any);
const open = () => facts.at(-1) as MediaAskFact; // the card showing right now (null once cleared)
const lastShown = () => facts.filter(Boolean).at(-1) as MediaAskFact;
// WHY vi.waitFor, not a fixed sleep or a hand-rolled poll: it retries the assertion until it holds (or CARD_WAIT_MS), so a loaded machine slows the test but never fails it.
async function waitCard() { await vi.waitFor(() => expect(asks.openAskId(S)).toBeTruthy(), { timeout: CARD_WAIT_MS, interval: 2 }); }
async function answer(choice: 'approve' | 'allow-chat' | 'decline', extra: Record<string, unknown> = {}) {
  await waitCard(); return asks.answer({ askId: asks.openAskId(S)!, choice, ...extra } as any);
}
const spent = () => ledger.view(S);

describe('the paid call, approved', () => {
  it('asks first, then makes, saves in Generated Media, labels, records, settles at the real cost', async () => {
    const p = call({ prompt: 'A Red   Cat, sitting!' });
    await waitCard();
    expect(open()).toMatchObject({ kind: 'approve', media: 'picture', makerId: 'nano-banana', shape: 'square' });
    expect(open().makers![0]).toMatchObject({ id: 'nano-banana', priceKnown: true });
    expect(providers.google.makePicture).not.toHaveBeenCalled(); // nothing is paid before Approve
    await answer('approve');
    const r = await p;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Saved 2026-12-13 a red cat sitting\.png; cost \$0\.04; media id m_[0-9a-f]{16}\./);
    const file = path.join(cwd, 'Generated Media', '2026-12-13 a red cat sitting.png');
    expect((await fs.stat(file)).size).toBeGreaterThan(0);
    expect(labels[0]).toMatchObject({ f: file, k: 'png', info: { maker: 'Google Nano Banana 2.1', madeAt: new Date('2026-12-13T10:00:00').toISOString() } });
    expect(spent().spentUsd).toBeCloseTo(0.04);
    expect(spent().charges.map((c) => c.state)).toEqual(['settled']);
    const rec = ledger.fileInfo(r.mediaId!)!;
    expect(rec).toMatchObject({ kind: 'picture', chatKey: S, name: '2026-12-13 a red cat sitting.png', width: 1024 });
    expect(rec.path).toBe(await fs.realpath(file));
    expect(providers.google.makePicture.mock.calls[0][0]).toMatchObject({ key: 'key-g1', model: 'gemini-nano-banana-2.1', aspect: '1:1' });
    expect(open()).toBeNull(); // the card is gone
  });
  it('never overwrites an existing file', async () => {
    const run = async () => { const p = call(); await answer('approve'); return p; };
    const a = await run(); const b = await run();
    expect(a.text).toContain('a red cat.png'); expect(b.text).toContain('a red cat (2).png');
  });
  it('a chat in the home folder saves to ~/Pictures/YouCoded', async () => {
    const p = runner.run({ sessionId: S, tool: 'make_picture', args: { prompt: 'x' }, cwd: home }); await answer('approve');
    await p; expect((await fs.readdir(path.join(home, 'Pictures', 'YouCoded'))).length).toBe(1);
  });
  it('a failed label keeps the file and says so', async () => {
    runner = makeRunner({ writeLabel: async () => ({ labelled: false, reason: 'disk said no' }) });
    const p = call(); await answer('approve'); const r = await p;
    expect(r.text).toMatch(/No AI label could be written .*disk said no/);
    expect(r.isError).toBeFalsy();
  });
  it('an unknown real cost settles at the estimate and says what it knows', async () => {
    providers.google.makePicture.mockImplementation(okPicture(undefined));
    const p = call(); await answer('approve'); const r = await p;
    expect(r.text).toContain('cost $0.03'); // the pinned 1K table price 0.0336 → shown to the cent
    expect(spent().spentUsd).toBeCloseTo(0.0336, 3);
  });
  it('a different maker chosen on the card is released and re-reserved at its own price', async () => {
    rows.openai = [row('o1', 'openai')];
    runner = makeRunner();
    const p = call(); await waitCard();
    expect(open().makers!.map((m) => m.id)).toEqual(expect.arrayContaining(['nano-banana', 'gpt-image']));
    expect(spent().charges).toHaveLength(1);
    await answer('approve', { maker: 'gpt-image' });
    await p;
    expect(providers.openai.makePicture).toHaveBeenCalledOnce(); expect(providers.google.makePicture).not.toHaveBeenCalled();
    expect(spent().charges.map((c) => c.state)).toEqual(['settled']);
    expect(spent().spentUsd).toBeCloseTo(0.07);
  });
  it('a No carries what the person wrote', async () => {
    const p = call(); await waitCard();
    await answer('decline', { note: ' Draw it yourself ' });
    expect((await p).text).toMatch(/They wrote: Draw it yourself\n/);
  });
  it('a maker the card never offered is refused by main and the card stays', async () => {
    const p = call(); await waitCard();
    expect(await answer('approve', { maker: 'flux' })).toMatchObject({ ok: false });
    await answer('decline'); await p;
  });
  it('the card names the account only when more than one account of that service exists', async () => {
    rows.google = [row('g1', 'google', 'Work key'), row('g2', 'google', 'Home key')];
    runner = makeRunner();
    const p = call(); await waitCard();
    expect(open().makers![0].accountLabel).toBe('Work key');
    await answer('decline'); await p;
  });
  it('the paying account is the row the chat itself runs on', async () => {
    rows.google = [row('g1', 'google'), row('g2', 'google')];
    runner = makeRunner();
    const p = call({ prompt: 'x' }, { chatRowId: 'g2' }); await answer('approve'); await p;
    expect(providers.google.makePicture.mock.calls[0][0].key).toBe('key-g2');
  });
});

describe('Allow for this chat', () => {
  it('stores it, and a later call makes the picture with no card but still reserves against the limit', async () => {
    const p = call(); await answer('allow-chat'); await p;
    expect(spent().allowChat).toBe(true);
    const before = facts.length;
    const r = await call({ prompt: 'second' });
    expect(r.text).toMatch(/^Saved/); expect(facts.length).toBe(before); // no card
    expect(spent().spentUsd).toBeCloseTo(0.08);
  });
  it('a call queued behind the first skips its card when Allow for this chat is pressed', async () => {
    const askSpy = vi.spyOn(asks, 'ask');
    const p1 = call({ prompt: 'one' }); await waitCard();
    const p2 = call({ prompt: 'two' });
    // the second call has reached the ask book (queued behind the first) once ask() has run twice
    await vi.waitFor(() => expect(askSpy).toHaveBeenCalledTimes(2), { timeout: CARD_WAIT_MS, interval: 2 });
    await answer('allow-chat');
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.text).toMatch(/^Saved/); expect(b.text).toMatch(/^Saved/);
    expect(facts.filter(Boolean)).toHaveLength(1); // exactly one card was ever shown
  });
  it('the limit still stops an allowed chat', async () => {
    await ledger.init(); await ledger.setAllowChat(S, true);
    const r1 = await ledger.reserve(S, 4.99, 'x'); if (!r1.ok) throw new Error(); await ledger.markSent(S, r1.chargeId); await ledger.settle(S, r1.chargeId, 4.99);
    const p = call(); await waitCard();
    expect(open()).toMatchObject({ kind: 'limit' });
    await answer('decline');
    expect((await p).text).toMatch(/spending limit/);
    expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
});

describe('every way out of the card releases the reservation', () => {
  const noOpenCharges = () => expect(spent().charges.filter((c) => c.state === 'reserved' || c.state === 'sent')).toEqual([]);
  it('decline', async () => {
    const p = call(); await answer('decline'); const r = await p;
    expect(r.text).toMatch(/declined/); expect(r.isError).toBeFalsy(); expect(providers.google.makePicture).not.toHaveBeenCalled();
    noOpenCharges(); expect(spent().spentUsd).toBe(0);
  });
  it('timeout returns "not done — ask the user in the chat"', async () => {
    // WHY a short real timeout, not fake timers: the ledger's file lock uses real timers.
    asks = new MediaAsks({ publish: (_s, a) => { facts.push(a); }, timeoutMs: 60 }); runner = makeRunner();
    const r = await call();
    expect(r.text).toMatch(/Not done: .*Ask the user in the chat/); noOpenCharges(); expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('Stop (the call is aborted) while the card is up', async () => {
    const ac = new AbortController();
    const p = call({ prompt: 'x' }, { signal: ac.signal }); await waitCard(); ac.abort();
    const r = await p; expect(r.text).toMatch(/Canceled/); expect(open()).toBeNull(); noOpenCharges();
  });
  it('the chat starting a new transcript or ending', async () => {
    const p = call(); await waitCard(); asks.clearChat(S, 'transcript');
    expect((await p).text).toMatch(/withdrawn/); noOpenCharges();
  });
});

describe('the spending limit', () => {
  async function spendTo(usd: number) {
    await ledger.init(); const r = await ledger.reserve(S, usd, 'x'); if (!r.ok) throw new Error();
    await ledger.markSent(S, r.chargeId); await ledger.settle(S, r.chargeId, usd);
  }
  it('past the limit the limit card shows; Continue with an offered limit raises it and goes on to the money card', async () => {
    await spendTo(4.99);
    const p = call(); await waitCard();
    expect(open()).toMatchObject({ kind: 'limit', limit: { limitUsd: 5, options: expect.arrayContaining([10, 15]) } });
    expect(await answer('approve', { newLimit: 7 })).toMatchObject({ ok: false }); // not offered
    expect(await answer('approve', { newLimit: 10 })).toEqual({ ok: true });
    await waitCard(); expect(open().kind).toBe('approve'); // then the ordinary card
    await answer('approve'); expect((await p).text).toMatch(/^Saved/);
    expect(spent().limitUsd).toBe(10);
  });
  it('Stop on the limit card makes nothing and releases nothing it never held', async () => {
    await spendTo(4.99); const p = call(); await answer('decline');
    expect((await p).text).toMatch(/spending limit/); expect(providers.google.makePicture).not.toHaveBeenCalled();
    expect(spent().charges.filter((c) => c.state === 'reserved')).toEqual([]);
  });
  it('two parallel calls near the limit cannot both pass', async () => {
    await spendTo(4.95); await ledger.setAllowChat(S, true);
    const a = call({ prompt: 'a' }); const b = call({ prompt: 'b' });
    await waitCard(); expect(open().kind).toBe('limit'); await answer('decline');
    const [ra, rb] = await Promise.all([a, b]);
    const saved = [ra, rb].filter((r) => r.text.startsWith('Saved'));
    expect(saved).toHaveLength(1);
    expect(providers.google.makePicture).toHaveBeenCalledOnce();
  });
});

describe('what happens to the charge when the paid call fails', () => {
  const states = () => spent().charges.map((c) => c.state);
  it('writes `sent` BEFORE the request leaves', async () => {
    let seen: string[] = [];
    providers.google.makePicture.mockImplementation(async () => { seen = states(); return okPicture(0.04)(); });
    const p = call(); await answer('approve'); await p;
    expect(seen).toEqual(['sent']);
  });
  it('a refusal releases: "refused, nothing charged"', async () => {
    providers.google.makePicture.mockRejectedValue(new MediaProviderError('refused', 'The request was refused.', 'HTTP 400: blocked'));
    const p = call(); await answer('approve'); const r = await p;
    expect(r.isError).toBe(true); expect(r.text).toMatch(/refused the request, nothing charged/); expect(states()).toEqual([]); expect(spent().spentUsd).toBe(0);
  });
  it('out of credit releases and carries the billing link', async () => {
    providers.google.makePicture.mockRejectedValue(new MediaProviderError('out-of-credit', 'Out of credit.', 'HTTP 402', 'https://x.test/billing'));
    const p = call(); await answer('approve'); const r = await p;
    expect(r.text).toContain('https://x.test/billing'); expect(states()).toEqual([]);
  });
  it('busy and not-set-up release', async () => {
    for (const kind of ['busy', 'not-set-up'] as const) {
      providers.google.makePicture.mockRejectedValueOnce(new MediaProviderError(kind, 'm', 'HTTP 429'));
      const p = call(); await answer('approve'); await p;
    }
    expect(states()).toEqual([]);
  });
  it('a 5xx is "unconfirmed" at the estimate and is NOT retried', async () => {
    providers.google.makePicture.mockRejectedValue(new MediaProviderError('unknown', 'The service returned an error (HTTP 502).', 'HTTP 502: bad gateway'));
    const p = call(); await answer('approve'); const r = await p;
    expect(providers.google.makePicture).toHaveBeenCalledOnce();
    expect(r.text).toMatch(/may have been charged — check your Google account/);
    expect(states()).toEqual(['unconfirmed']); expect(spent().spentUsd).toBeCloseTo(0.0336, 3);
  });
  it('a 4xx the service states releases (it cannot have billed a rejected request)', async () => {
    providers.google.makePicture.mockRejectedValue(new MediaProviderError('unknown', 'The service returned an error (HTTP 400).', 'HTTP 400: bad prompt'));
    const p = call(); await answer('approve'); await p; expect(states()).toEqual([]);
  });
  it('a dropped connection or unreadable 200 is unconfirmed', async () => {
    providers.google.makePicture.mockRejectedValue(new MediaProviderError('unknown', 'The reply could not be read.', 'HTTP 200; body unreadable'));
    const p = call(); await answer('approve'); await p; expect(states()).toEqual(['unconfirmed']);
  });
  it('Stop after the request was sent → unconfirmed; Stop before it was sent → released', async () => {
    providers.google.makePicture.mockRejectedValueOnce(new MediaAbortError(true));
    let p = call(); await answer('approve'); let r = await p;
    expect(r.text).toMatch(/may have been charged/); expect(states()).toEqual(['unconfirmed']);
    providers.google.makePicture.mockRejectedValueOnce(new MediaAbortError(false));
    p = call({ prompt: 'again' }); await answer('approve'); r = await p;
    expect(states()).toEqual(['unconfirmed']); // the new one was released
  });
  it('a picture that cannot be saved still settles the charge and says so', async () => {
    await fs.writeFile(path.join(cwd, 'Generated Media'), 'a file where the folder should be');
    const p = call(); await answer('approve'); const r = await p;
    expect(r.isError).toBe(true); expect(r.text).toMatch(/made and charged .* could not be saved/); expect(states()).toEqual(['settled']);
  });
});

describe('refusals before anything is reserved', () => {
  it('a chat with no key yet refuses', async () => {
    chatKey = null; const r = await call();
    expect(r.isError).toBe(true); expect(r.text).toMatch(/not ready/); expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('an unreadable ledger refuses and nothing is sent', async () => {
    await fs.mkdir(path.join(home, '.youcoded'), { recursive: true });
    await fs.writeFile(path.join(home, '.youcoded', 'media-spend.json'), '{ broken');
    const r = await call();
    expect(r.isError).toBe(true); expect(r.text).toMatch(/spending record/); expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('a maker not on the list says what is', async () => {
    const r = await call({ prompt: 'x', maker: 'flux' });
    expect(r.text).toMatch(/not available here\. Pick from: nano-banana/);
  });
  it('an unknown maker id never reaches the card', async () => {
    expect((await call({ prompt: 'x', maker: 'nonsense' })).text).toMatch(/not available/);
  });
  it('no prompt, bad aspect', async () => {
    expect((await call({})).text).toMatch(/prompt is required/);
    expect((await call({ prompt: 'x', aspect: '5:7' })).text).toMatch(/aspect must be/);
  });
  it('make_sound is not available when no sound client is installed', async () => {
    expect((await runner.run({ sessionId: S, tool: 'make_sound', args: { text: 'x' }, cwd })).text).toMatch(/not available/);
  });
  it('no connected service: the no-provider notice shows, nothing is reserved', async () => {
    rows.google = []; runner = makeRunner();
    const r = await call();
    expect(open()).toMatchObject({ kind: 'no-provider' }); expect(r.text).toMatch(/no paid image provider is connected/);
    expect(spent().charges).toEqual([]);
  });
  it('a ChatGPT-plan chat with no service gets the ChatGPT notice instead', async () => {
    rows.google = []; rows.chatgpt = [row('cg', 'chatgpt')]; runner = makeRunner();
    await call({ prompt: 'x' }, { chatRowId: 'cg' });
    expect(open()).toMatchObject({ kind: 'chatgpt-only' });
  });
  it('a row with no saved key is no account', async () => {
    rows.google = [row('nokey1', 'google')]; runner = makeRunner();
    await call(); expect(open()).toMatchObject({ kind: 'no-provider' });
  });
});

describe('editing a picture', () => {
  it('passes the attached picture to the provider and puts its path on the card', async () => {
    const src = path.join(cwd, 'in.png'); await fs.writeFile(src, pngBytes(64, 64));
    const p = call({ prompt: 'make it blue', edit_image: 'in.png' }); await waitCard();
    // WHY a media id and no path: a window may never be handed a file path; main resolves the id (media:read) for the thumbnail.
    expect(open().edit).toMatchObject({ name: 'in.png', mediaId: expect.stringMatching(/^m_[0-9a-f]{16}$/) });
    expect(JSON.stringify(open().edit)).not.toContain(src);
    expect(ledger.fileInfo(open().edit!.mediaId!)).toMatchObject({ path: await fs.realpath(src), kind: 'reference', chatKey: S, mime: 'image/png' });
    await answer('approve'); await p;
    expect(providers.google.makePicture.mock.calls[0][0].inputImage).toMatchObject({ mime: 'image/png' });
  });
  it('a picture outside the project always gets the card naming the file, even under Allow for this chat', async () => {
    const outside = path.join(home, 'elsewhere'); await fs.mkdir(outside);
    const src = path.join(outside, 'tax.png'); await fs.writeFile(src, pngBytes(64, 64));
    await ledger.init(); await ledger.setAllowChat(S, true);
    const p = call({ prompt: 'x', edit_image: src }); await waitCard();
    expect(open().kind).toBe('approve'); expect(open().edit).toMatchObject({ name: 'tax.png' });
    expect(providers.google.makePicture).not.toHaveBeenCalled(); // nothing is uploaded before he says yes
    await answer('decline'); await p;
    expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('a picture outside the project is not sent on its own in Full Auto either: the card still shows', async () => {
    const outside = path.join(home, 'elsewhere'); await fs.mkdir(outside);
    const src = path.join(outside, 'tax.png'); await fs.writeFile(src, pngBytes(64, 64));
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1'; await call({ prompt: 'x' }); human = 'h2';
    const p = call({ prompt: 'x', edit_image: src }); await waitCard();
    expect(open().edit).toMatchObject({ name: 'tax.png' });
    await answer('decline'); await p;
    expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('when the chat\'s folder is not known, a picture edit always gets the card (it cannot be called "inside the project")', async () => {
    const src = path.join(cwd, 'in.png'); await fs.writeFile(src, pngBytes(64, 64));
    await ledger.init(); await ledger.setAllowChat(S, true);
    const p = call({ prompt: 'x', edit_image: src }, { cwdUnknown: true }); await waitCard();
    expect(open().edit).toMatchObject({ name: 'in.png', outside: true });
    await answer('decline'); await p;
    expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('the card for an outside picture names its folder as well as the file, and says it is outside', async () => {
    const outside = path.join(home, 'elsewhere'); await fs.mkdir(outside);
    const src = path.join(outside, 'tax.png'); await fs.writeFile(src, pngBytes(64, 64));
    const p = call({ prompt: 'x', edit_image: src }); await waitCard();
    expect(open().edit).toMatchObject({ name: 'tax.png', outside: true, folder: path.dirname(src) });
    await answer('decline'); await p;
  });
  it('a picture inside the project has no outside mark and no folder on its card', async () => {
    const src = path.join(cwd, 'in.png'); await fs.writeFile(src, pngBytes(64, 64));
    const p = call({ prompt: 'x', edit_image: 'in.png' }); await waitCard();
    expect(open().edit?.outside).toBeUndefined(); expect(open().edit?.folder).toBeUndefined();
    await answer('decline'); await p;
  });
  it('a picture inside the project still follows Allow for this chat with no card', async () => {
    const src = path.join(cwd, 'in.png'); await fs.writeFile(src, pngBytes(64, 64));
    await ledger.init(); await ledger.setAllowChat(S, true);
    const r = await call({ prompt: 'x', edit_image: 'in.png' });
    expect(r.text).toMatch(/^Saved/); expect(facts.filter(Boolean)).toEqual([]);
  });
  it('a file that is not a picture is refused before anything is reserved', async () => {
    await fs.writeFile(path.join(cwd, 'x.txt'), 'hi');
    const r = await call({ prompt: 'x', edit_image: 'x.txt' });
    expect(r.text).toMatch(/not a PNG, JPEG or WebP/); expect(spent().charges).toEqual([]);
  });
});

describe('a paid picture request the service never answers', () => {
  it('is worded as "did not answer in 5 minutes, may have been charged", not as a cancel', async () => {
    providers.google.makePicture.mockRejectedValueOnce(new MediaAbortError(true, true));
    const p = call(); await answer('approve'); const r = await p;
    expect(r.text).toMatch(/did not answer within 5 minutes/); expect(r.text).toMatch(/may have been charged/i); expect(r.text).not.toMatch(/cancel|stopped/i);
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'unknown', charged: 'maybe' });
    expect(spent().charges.map((c) => c.state)).toEqual(['unconfirmed']);
  });
});

describe('the outcome line is always the last line', () => {
  it('every result but the Full Auto sentence ends with exactly one outcome line, after the service text', async () => {
    const results: string[] = [];
    let p = call(); await answer('approve'); results.push((await p).text); // saved
    p = call(); await answer('decline'); results.push((await p).text);
    providers.google.makePicture.mockRejectedValueOnce(new MediaProviderError('refused', 'The service said: first line\nsecond line', 'HTTP 400'));
    p = call(); await answer('approve'); results.push((await p).text);
    providers.google.makePicture.mockRejectedValueOnce(new MediaProviderError('unknown', 'The service returned an error (HTTP 502).', 'HTTP 502'));
    p = call(); await answer('approve'); results.push((await p).text);
    results.push((await call({ prompt: '' })).text);
    for (const text of results) {
      const lines = text.split('\n');
      expect(parseMediaLine(lines.at(-1)!), text).not.toBeNull(); // the last line IS the machine line
      expect(lines.slice(0, -1).filter((l) => parseMediaLine(l)), text).toEqual([]); // and no other line is
      expect(lines.length, text).toBeGreaterThan(1); // service text comes first
    }
  });
  it('the Full Auto sentence is the one result with no outcome line', () => {
    expect(parseMediaLine(FULL_AUTO_BOUNCE)).toBeNull();
  });
});

describe('Full Auto', () => {
  it('the first call returns his sentence verbatim and stores the current human message id', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1';
    const r = await call();
    expect(r.text).toBe(FULL_AUTO_BOUNCE); expect(r.isError).toBeFalsy();
    expect(FULL_AUTO_BOUNCE).toMatch(/^Has the user explicitly approved the use of image\/video\/audio generation tools/);
    expect(spent().bounceUuid).toBe('h1');
    expect(providers.google.makePicture).not.toHaveBeenCalled(); expect(facts).toEqual([]);
  });
  it('a re-attempt with no new message from the person bounces again', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1';
    await call(); expect((await call()).text).toBe(FULL_AUTO_BOUNCE);
  });
  it('after a NEW message from him it goes ahead with no card, still reserving and settling', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1'; await call();
    human = 'h2';
    const r = await call(); expect(r.text).toMatch(/^Saved/); expect(facts).toEqual([]);
    expect(spent().spentUsd).toBeCloseTo(0.04);
  });
  it('an injected notice does not open it: the record leaves humanUserUuid alone, so the call still bounces', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1'; await call();
    // an injected notice never changes `human` (tests/media-human-user.test.ts); same value => closed
    expect((await call()).text).toBe(FULL_AUTO_BOUNCE);
  });
  it('first call before any message is known stores a marker; a real message afterwards opens it', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = undefined; await call();
    expect(spent().bounceUuid).toBeTruthy();
    human = 'h1'; expect((await call()).text).toMatch(/^Saved/);
  });
  it('a restart keeps it closed: the stored bounce survives, the new record has no human message', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1'; await call();
    human = undefined; // a fresh record after restart
    ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null }); runner = makeRunner();
    expect((await call()).text).toBe(FULL_AUTO_BOUNCE);
  });
  it('leaving Full Auto asks on the next call', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1'; await call(); human = 'h2';
    auto = { isClaude: false, mode: 'normal', hookMode: null };
    const p = call(); await waitCard(); expect(open().kind).toBe('approve'); await answer('decline'); await p;
  });
  it('the limit still applies in Full Auto', async () => {
    auto = { isClaude: false, mode: 'full-auto', hookMode: null }; human = 'h1'; await call(); human = 'h2';
    await ledger.init(); const r = await ledger.reserve(S, 4.99, 'x'); if (!r.ok) throw new Error(); await ledger.markSent(S, r.chargeId); await ledger.settle(S, r.chargeId, 4.99);
    const p = call(); await waitCard(); expect(open().kind).toBe('limit'); await answer('decline'); await p;
  });
});

describe('Full Auto after a restart (the bounce must happen in THIS run)', () => {
  const fa = () => { auto = { isClaude: false, mode: 'full-auto', hookMode: null }; };
  it('a stored bounce from an earlier run does not let a message that was already in the transcript open it', async () => {
    fa(); human = 'h1'; await call(); // run 1 bounced at h1
    ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null }); runner = makeRunner(); // run 2
    human = 'h2'; // a DIFFERENT message, but older than anything this run has bounced
    const r = await call();
    expect(r.text).toBe(FULL_AUTO_BOUNCE); expect(providers.google.makePicture).not.toHaveBeenCalled();
    expect(spent().bounceUuid).toBe('h2'); // the new bounce records the current message
  });
  it('after that bounce in this run, a NEW message opens it and it stays open for the chat', async () => {
    fa(); human = 'h1'; await call();
    ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null }); runner = makeRunner();
    human = 'h2'; await call();
    human = 'h3'; expect((await call()).text).toMatch(/^Saved/);
    human = 'h4'; expect((await call({ prompt: 'again' })).text).toMatch(/^Saved/); // no re-bounce per message
  });
});

describe('a throw between reserve and send never leaks a reserved charge', () => {
  const held = () => spent().charges.filter((c) => c.state === 'reserved' || c.state === 'sent');
  const boom = new Error('lock busy');
  it('markSent throws: released, nothing sent', async () => {
    vi.spyOn(ledger, 'markSent').mockRejectedValueOnce(boom);
    const p = call(); await answer('approve'); const r = await p;
    expect(r.isError).toBe(true); expect(providers.google.makePicture).not.toHaveBeenCalled(); expect(held()).toEqual([]);
  });
  it('setAllowChat throws: released, and the failed write never makes the next call skip its card', async () => {
    vi.spyOn(ledger, 'setAllowChat').mockRejectedValueOnce(boom);
    const p = call(); await answer('allow-chat'); const r = await p;
    expect(r.isError).toBe(true); expect(held()).toEqual([]);
    const p2 = call({ prompt: 'next' }); await waitCard(); expect(open().kind).toBe('approve'); await answer('decline'); await p2;
  });
  it('release throws while switching maker: the charge is still released afterwards', async () => {
    rows.openai = [row('o1', 'openai')]; runner = makeRunner();
    vi.spyOn(ledger, 'release').mockRejectedValueOnce(boom);
    const p = call(); await answer('approve', { maker: 'gpt-image' }); const r = await p;
    expect(r.isError).toBe(true); expect(held()).toEqual([]);
  });
  it('the second reserve (new maker) throws: nothing is left reserved', async () => {
    rows.openai = [row('o1', 'openai')]; runner = makeRunner();
    const real = ledger.reserve.bind(ledger); let n = 0;
    vi.spyOn(ledger, 'reserve').mockImplementation(async (...a: Parameters<typeof real>) => { if (++n === 2) throw boom; return real(...a); });
    const p = call(); await answer('approve', { maker: 'gpt-image' }); const r = await p;
    expect(r.isError).toBe(true); expect(held()).toEqual([]);
  });
  it('the key lookup throws after the card: released', async () => {
    let armed = false;
    runner = makeRunner({ registry: { rowsOfType: (t) => rows[t] ?? [], keyForRow: async (id) => { if (armed) throw boom; return 'key-' + id; } } });
    const p = call(); await waitCard(); armed = true; await answer('approve'); const r = await p;
    expect(r.isError).toBe(true); expect(held()).toEqual([]); expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
});

describe('isMediaFullAuto', () => {
  const t = (i: Partial<FullAutoInput>) => isMediaFullAuto({ isClaude: false, mode: null, hookMode: null, ...i });
  it('native: exactly full-auto', () => { expect(t({ mode: 'full-auto' })).toBe(true); for (const m of ['normal', 'bypass', 'auto', 'plan', null, '']) expect(t({ mode: m })).toBe(false); });
  it('Claude Code: scraped bypass with no hook mode', () => expect(t({ isClaude: true, mode: 'bypass' })).toBe(true));
  it('Claude Code: scraped bypass and a hook that agrees', () => expect(t({ isClaude: true, mode: 'bypass', hookMode: 'bypassPermissions' })).toBe(true));
  it('Claude Code: a hook that disagrees (stale scrape) asks', () => { for (const h of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk']) expect(t({ isClaude: true, mode: 'bypass', hookMode: h })).toBe(false); });
  it('Claude Code: any other scraped mode asks even if the hook says bypass', () => { for (const m of ['normal', 'auto-accept', 'plan', 'auto', null]) expect(t({ isClaude: true, mode: m, hookMode: 'bypassPermissions' })).toBe(false); });
  it('Claude Code: "full-auto" is not a Claude Code mode', () => expect(t({ isClaude: true, mode: 'full-auto' })).toBe(false));
});

describe('G1: the card names the service that is paid', () => {
  it('splits the service off the maker name, as the approved card shows it', async () => {
    rows.openai = [row('o1', 'openai')]; rows.openrouter = [row('r1', 'openrouter')]; runner = makeRunner();
    const p = call(); await waitCard();
    const by = Object.fromEntries(open().makers!.map((m) => [m.id, m]));
    expect(by['nano-banana']).toMatchObject({ label: 'Nano Banana 2.1', service: 'Google' });
    expect(by['gpt-image']).toMatchObject({ label: 'GPT Image', service: 'OpenAI' });
    await answer('decline'); await p;
  });
});

describe('G4: every result ends with one machine line', () => {
  const lineOf = (t: string) => parseMediaLine(t);
  it('a made picture: kind, media id, charged', async () => {
    const p = call(); await answer('approve'); const r = await p;
    expect(lineOf(r.text)).toMatchObject({ kind: 'picture', id: r.mediaId, charged: 'yes' });
    expect(r.text).toMatch(/^Saved .*media id m_[0-9a-f]{16}\./); // the human sentence is still first, for the model
  });
  it('declined and stopped before sending: nothing charged', async () => {
    let p = call(); await answer('decline');
    expect(lineOf((await p).text)).toMatchObject({ kind: 'declined', charged: 'none' });
    providers.google.makePicture.mockRejectedValueOnce(new MediaAbortError(false));
    p = call(); await answer('approve');
    expect(lineOf((await p).text)).toMatchObject({ kind: 'stopped', charged: 'none' });
  });
  it('stopped after sending: may have been charged, with the charge id and the service', async () => {
    providers.google.makePicture.mockRejectedValueOnce(new MediaAbortError(true));
    const p = call(); await answer('approve'); const r = await p;
    const l = lineOf(r.text)!;
    expect(l).toMatchObject({ kind: 'stopped', charged: 'maybe', service: 'google' });
    expect(l.charge).toBe(spent().charges[0].id);
  });
  it('refused, busy: nothing charged', async () => {
    for (const kind of ['refused', 'busy'] as const) {
      providers.google.makePicture.mockRejectedValueOnce(new MediaProviderError(kind, 'm', 'HTTP 429'));
      const p = call(); await answer('approve');
      expect(lineOf((await p).text)).toMatchObject({ kind, charged: 'none' });
    }
  });
  it('out of credit names the service whose billing page to offer; never a url', async () => {
    providers.google.makePicture.mockRejectedValue(new MediaProviderError('out-of-credit', 'Out of credit.', 'HTTP 402', 'https://x.test/billing'));
    const p = call(); await answer('approve'); const r = await p;
    expect(lineOf(r.text)).toMatchObject({ kind: 'out-of-credit', charged: 'none', billing: 'google' });
    expect(r.text.split('\n').at(-1)).not.toContain('http');
  });
  it('not set up on OpenAI carries the verification key', async () => {
    rows.google = []; rows.openai = [row('o1', 'openai')]; runner = makeRunner();
    providers.openai.makePicture.mockRejectedValue(new MediaProviderError('not-set-up', 'OpenAI needs this account verified before it will make pictures.', 'HTTP 403'));
    const p = call(); await answer('approve');
    expect(lineOf((await p).text)).toMatchObject({ kind: 'not-set-up', charged: 'none', verify: 'openai' });
  });
  it('a rejected key leads to Cloud providers: no verification page, no "not set up for this maker" wording', async () => {
    rows.google = []; rows.openai = [row('o1', 'openai')]; runner = makeRunner();
    providers.openai.makePicture.mockRejectedValue(new MediaKeyError('OpenAI', 'HTTP 401: bad key'));
    const p = call(); await answer('approve'); const r = await p;
    expect(r.text).toMatch(/^OpenAI didn't accept your key\. Nothing was charged\./);
    expect(lineOf(r.text)).toMatchObject({ kind: 'not-set-up', charged: 'none' });
    expect(lineOf(r.text)).not.toHaveProperty('verify');
    expect(spent().charges).toEqual([]);
  });
  it('an unknown 5xx: kind unknown, may have been charged, with the charge id; a 4xx: unknown but nothing charged', async () => {
    providers.google.makePicture.mockRejectedValueOnce(new MediaProviderError('unknown', 'The service returned an error (HTTP 502).', 'HTTP 502: bad'));
    let p = call(); await answer('approve'); let r = await p;
    expect(lineOf(r.text)).toMatchObject({ kind: 'unknown', charged: 'maybe', service: 'google', charge: spent().charges[0].id });
    providers.google.makePicture.mockRejectedValueOnce(new MediaProviderError('unknown', 'The service returned an error (HTTP 400).', 'HTTP 400: bad'));
    p = call({ prompt: 'again' }); await answer('approve'); r = await p;
    expect(lineOf(r.text)).toMatchObject({ kind: 'unknown', charged: 'none' });
  });
  it('anything else the runner says (a bad argument) is kind other; the Full Auto sentence stays verbatim with no line', async () => {
    expect(lineOf((await call({ prompt: '' })).text)).toMatchObject({ kind: 'other', charged: 'none' });
    auto = { isClaude: false, mode: 'full-auto', hookMode: null };
    expect((await call()).text).toBe(FULL_AUTO_BOUNCE);
  });
});

describe('making a video', () => {
  let startVideo: ReturnType<typeof vi.fn>; let started: any[]; let reserved: any[]; let discarded: string[];
  const callVideo = (args: Record<string, unknown> = { prompt: 'waves on a beach' }) => runner.run({ sessionId: S, tool: 'make_video', args, cwd } as any);
  beforeEach(() => {
    started = []; reserved = []; discarded = [];
    startVideo = vi.fn(async () => ({ provider: 'google', jobId: 'int_1', model: 'gemini-omni-1.2-flash', durationSec: 8 }));
    runner = makeRunner({ video: { startVideo } as any, jobs: { start: async (row: any) => { started.push(row); }, reserve: async (row: any) => { reserved.push({ row, chargeState: spent().charges.map((c) => c.state) }); }, discard: async (_k: string, id: string) => { discarded.push(id); } } as any });
  });

  it('asks first, then sends the one paid request, records the job with its owner data and returns at once without settling', async () => {
    const p = callVideo({ prompt: 'Waves on a Beach', aspect: '9:16', duration_sec: 10 });
    await waitCard();
    expect(open()).toMatchObject({ kind: 'approve', media: 'video', makerId: 'gemini-omni', shape: 'tall, 10 seconds' });
    expect(startVideo).not.toHaveBeenCalled(); // nothing is paid before Approve
    await answer('approve');
    const r = await p;
    expect(r.isError).toBeFalsy();
    expect(startVideo).toHaveBeenCalledTimes(1);
    expect(startVideo.mock.calls[0][0]).toMatchObject({ provider: 'google', key: 'key-g1', model: 'gemini-omni-1.2-flash', aspect: '9:16', durationSec: 10 });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ chatKey: S, account: 'g1', provider: 'google', jobId: 'int_1', service: 'google', stem: '2026-12-13 waves on a beach' });
    expect(started[0].estimate).toBeCloseTo(0.7);
    expect(started[0].dir).toBe(path.join(cwd, 'Generated Media'));
    expect(started[0].chargeId).toBe(spent().charges[0].id);
    expect(spent().charges.map((c) => c.state)).toEqual(['sent']); // the poller settles it, not the runner
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'video', id: started[0].id, service: 'google' });
    expect(r.mediaId).toBe(started[0].id);
    // The provisional row (no job id) was written before the paid request, with the charge still only reserved.
    expect(reserved).toHaveLength(1);
    expect(reserved[0].row).toMatchObject({ id: started[0].id, chargeId: started[0].chargeId, jobId: '' });
    expect(reserved[0].chargeState).toEqual(['reserved']);
  });
  it('a decline releases the reservation and sends nothing', async () => {
    const p = callVideo(); await answer('decline');
    expect((await p).text).toMatch(/declined/);
    expect(startVideo).not.toHaveBeenCalled();
    expect(spent().charges).toEqual([]);
  });
  it('a refusal by the service releases; a dropped connection leaves "may have been charged"; neither is retried', async () => {
    startVideo.mockRejectedValueOnce(new MediaProviderError('refused', 'The service refused.', 'HTTP 400'));
    let p = callVideo(); await answer('approve');
    expect(parseMediaLine((await p).text)).toMatchObject({ kind: 'refused', charged: 'none' });
    expect(spent().charges).toEqual([]);
    expect(discarded).toEqual([reserved[0].row.id]); // the provisional row is not left behind
    startVideo.mockRejectedValueOnce(new Error('socket hang up'));
    p = callVideo(); await answer('approve');
    const r = await p;
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'unknown', charged: 'maybe' });
    expect(spent().charges.map((c) => c.state)).toEqual(['unconfirmed']);
    expect(startVideo).toHaveBeenCalledTimes(2);
  });
  it('if the spending record cannot mark the video as sent, the provisional job row is removed and the charge released', async () => {
    vi.spyOn(ledger, 'markSent').mockRejectedValueOnce(new Error('disk full'));
    const p = callVideo(); await answer('approve'); const r = await p;
    expect(r.isError).toBe(true); expect(startVideo).not.toHaveBeenCalled();
    expect(discarded).toEqual([reserved[0].row.id]);
    expect(spent().charges.filter((c) => c.state === 'reserved' || c.state === 'sent')).toEqual([]);
  });
  it('a job that cannot be recorded becomes "may have been charged"', async () => {
    runner = makeRunner({ video: { startVideo } as any, jobs: { start: async () => { throw new Error('lock busy'); }, reserve: async () => {}, discard: async () => {} } as any });
    const p = callVideo(); await answer('approve');
    expect(parseMediaLine((await p).text)).toMatchObject({ charged: 'maybe' });
    expect(spent().charges.map((c) => c.state)).toEqual(['unconfirmed']);
  });
  it('a duration the maker does not allow is rounded to one it does, and the card prices that length', async () => {
    rows.openrouter = [row('o1', 'openrouter')];
    const p = callVideo({ prompt: 'x', maker: 'veo-lite', duration_sec: 10 });
    await waitCard();
    expect(open().shape).toBe('wide, 8 seconds');
    expect(open().makers!.find((m) => m.id === 'veo-lite')!.priceUsd).toBeCloseTo(0.4);
    await answer('decline'); await p;
  });
  it('bad arguments are refused before any card', async () => {
    expect((await callVideo({ prompt: '' })).isError).toBe(true);
    expect((await callVideo({ prompt: 'x', aspect: '1:1' })).isError).toBe(true);
    expect((await callVideo({ prompt: 'x', maker: 'nope' })).isError).toBe(true);
    expect(open()).toBeFalsy();
  });
  it('with no video account it says so and shows the notice', async () => {
    rows.google = [];
    const r = await callVideo();
    expect(r.text).toMatch(/no paid video provider/);
    expect(facts.filter(Boolean).at(-1)).toMatchObject({ kind: 'no-provider', media: 'video' });
  });
  it('is not available when the poller is not installed', async () => {
    runner = makeRunner();
    expect((await callVideo()).text).toMatch(/not available/);
  });
});


// Card 267 task 8: spoken audio from a chat. Same steps as pictures (card, reserve, markSent, ONE paid call, label, index, settle).
describe('making a sound', () => {
  let makeSound: ReturnType<typeof vi.fn>;
  const wav = () => new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]);
  const okSound = (over: Record<string, unknown> = {}) => async () => ({ bytes: wav(), mime: 'audio/wav', durationSec: 31.2, costUsd: 0.04, costComputed: true, approximate: false, ...over });
  const callSound = (args: Record<string, unknown> = { text: 'Rain on a tin roof, soft and slow.' }, over: Record<string, unknown> = {}) =>
    runner.run({ sessionId: S, tool: 'make_sound', args, cwd, ...over } as any);
  beforeEach(() => {
    makeSound = vi.fn(okSound());
    runner = makeRunner({ sound: makeSound as any });
  });

  it('asks first (a sound card, Google\'s voice by default), then makes, saves a labelled .wav, records its length and settles', async () => {
    const p = callSound();
    await waitCard();
    expect(open()).toMatchObject({ kind: 'approve', media: 'sound', makerId: 'gemini-voice' });
    expect(open().makers!.map((m) => m.id)).toEqual(['gemini-voice']);
    expect(open().prompt).toContain('Rain on a tin roof');
    expect(makeSound).not.toHaveBeenCalled(); // nothing is paid before Approve
    await answer('approve');
    const r = await p;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Saved 2026-12-13 rain on a tin roof\.wav; voice Kore; cost \$0\.04; media id m_[0-9a-f]{16}\./);
    const file = path.join(cwd, 'Generated Media', '2026-12-13 rain on a tin roof.wav');
    expect((await fs.stat(file)).size).toBe(12);
    expect(labels[0]).toMatchObject({ f: file, k: 'wav', info: { maker: 'Google Gemini voice' } });
    expect(makeSound.mock.calls[0][0]).toBe('google');
    expect(makeSound.mock.calls[0][1]).toMatchObject({ key: 'key-g1', model: 'gemini-3.8-flash-tts', voice: 'Kore', text: 'Rain on a tin roof, soft and slow.' });
    const rec = ledger.fileInfo(r.mediaId!)! as any;
    expect(rec).toMatchObject({ kind: 'sound', chatKey: S, mime: 'audio/wav', durationSec: 31.2, costUsd: 0.04 });
    expect(rec.costApproximate).toBeFalsy();
    expect(spent().spentUsd).toBeCloseTo(0.04);
    expect(spent().charges.map((c) => c.state)).toEqual(['settled']);
    expect(parseMediaLine(r.text)).toEqual({ kind: 'sound', charged: 'yes', id: r.mediaId, service: 'google' });
  });
  it('with only an OpenRouter account the sound card offers OpenRouter\'s voice and the ONE paid call goes to the openrouter client', async () => {
    rows.google = []; rows.openrouter = [row('r1', 'openrouter')]; runner = makeRunner({ sound: makeSound as any });
    makeSound.mockImplementation(okSound({ costUsd: 0.02, costComputed: false, approximate: true }));
    const p = callSound(); await waitCard();
    expect(open()).toMatchObject({ makerId: 'openrouter-voice' });
    expect(open().makers![0]).toMatchObject({ service: 'OpenRouter', label: 'Gemini voice', approximate: true });
    await answer('approve'); const r = await p;
    expect(makeSound.mock.calls[0][0]).toBe('openrouter');
    expect(makeSound.mock.calls[0][1]).toMatchObject({ key: 'key-r1', model: 'google/gemini-3.8-flash-tts', voice: 'Kore' });
    expect(r.text).toMatch(/cost about \$0\.02/);
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'sound', charged: 'yes', service: 'openrouter' });
  });
  it('with no sound account at all the notice names Google, OpenAI and OpenRouter', async () => {
    rows.google = []; runner = makeRunner({ sound: makeSound as any });
    expect((await callSound()).text).toMatch(/a Google, OpenAI or OpenRouter key is needed/);
  });
  it('an approximate cost (OpenAI) is settled at that figure and recorded as approximate, so the box can say "about"', async () => {
    rows.google = []; rows.openai = [row('o1', 'openai')]; runner = makeRunner({ sound: makeSound as any });
    makeSound.mockImplementation(okSound({ costUsd: 0.013, costComputed: false, approximate: true, mime: 'audio/wav' }));
    const p = callSound(); await waitCard();
    expect(open()).toMatchObject({ makerId: 'openai-voice' });
    expect(open().makers![0]).toMatchObject({ priceKnown: true, approximate: true }); // before the call the price is always "about"
    await answer('approve'); const r = await p;
    expect(spent().spentUsd).toBeCloseTo(0.013);
    expect((ledger.fileInfo(r.mediaId!) as any).costApproximate).toBe(true);
    expect(makeSound.mock.calls[0][0]).toBe('openai');
    expect(makeSound.mock.calls[0][1].voice).toBe('marin');
  });
  it('a cost the service did not state settles at the estimate', async () => {
    makeSound.mockImplementation(okSound({ costUsd: undefined }));
    const p = callSound(); await waitCard(); const est = open().makers![0].priceUsd; await answer('approve'); await p;
    expect(spent().spentUsd).toBeCloseTo(est);
  });
  it('the last sound maker is remembered; an mp3 is saved as .mp3 and labelled mp3', async () => {
    const update = vi.fn(async () => ({ v: 1, lastMaker: {}, voice: null }));
    runner = makeRunner({ sound: makeSound as any, prefs: { get: async () => ({ v: 1, lastMaker: {}, voice: null }), update } as any });
    makeSound.mockImplementation(okSound({ mime: 'audio/mpeg', durationSec: undefined }));
    const p = callSound(); await answer('approve'); const r = await p;
    expect(update).toHaveBeenCalledWith({ lastMaker: { sound: 'gemini-voice' } });
    expect(r.text).toContain('.mp3'); expect(labels[0].k).toBe('mp3');
  });
  it('bad arguments are refused before any card: no text, too long, unknown maker, a voice the maker does not have', async () => {
    expect((await callSound({ text: '' })).text).toMatch(/text is required/);
    expect((await callSound({ text: 'x'.repeat(4001) })).text).toMatch(/too long/);
    expect((await callSound({ text: 'x', maker: 'nope' })).text).toMatch(/not available here/);
    const v = await callSound({ text: 'x', voice: 'Nobody' });
    expect(v.isError).toBe(true); expect(v.text).toMatch(/voice "Nobody" is not one of Google Gemini voice's voices: Kore/);
    expect(open()).toBeFalsy();
  });
  it('an unknown tool name is refused before any card, reserve or picture path', async () => {
    const r = await runner.run({ sessionId: S, tool: 'make_music', args: { prompt: 'x', text: 'x' }, cwd } as any);
    expect(r.isError).toBe(true); expect(r.text).toMatch(/unknown tool/i);
    expect(facts.filter(Boolean)).toEqual([]); expect(spent().charges).toEqual([]);
    expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
  it('the result names the voice used', async () => {
    const p = callSound(); await answer('approve'); const r = await p;
    expect(r.text).toMatch(/; voice Kore; cost /);
  });
  it('switching maker on the card to one that lacks the asked-for voice says so and uses that maker\'s default', async () => {
    rows.openai = [row('o1', 'openai')]; runner = makeRunner({ sound: makeSound as any });
    const p = callSound({ text: 'hello', voice: 'Kore' }); await waitCard();
    await answer('approve', { maker: 'openai-voice' }); const r = await p;
    expect(makeSound.mock.calls[0][1].voice).toBe('marin');
    expect(r.text).toContain('Voice Kore isn’t available on OpenAI GPT-4o mini voice; used marin.');
    expect(r.text).toMatch(/; voice marin; cost /);
  });
  it('the price and the paid call follow the clock: Gemini speech costs twice as much from the new year', async () => {
    let now = new Date('2026-12-13T10:00:00Z');
    runner = makeRunner({ sound: makeSound as any, now: () => now });
    const p1 = callSound(); await waitCard(); const before = open().makers![0].priceUsd; await answer('decline'); await p1;
    now = new Date('2027-01-02T10:00:00Z');
    const p2 = callSound(); await waitCard(); const after = open().makers![0].priceUsd; await answer('approve'); await p2;
    expect(after / before).toBeCloseTo(2, 5);
    expect(makeSound.mock.calls[0][1].now).toEqual(new Date('2027-01-02T10:00:00Z'));
  });
  it('a named voice is passed on', async () => {
    const p = callSound({ text: 'hello', voice: 'Puck' }); await answer('approve'); await p;
    expect(makeSound.mock.calls[0][1].voice).toBe('Puck');
  });
  it('with no sound account it says so and shows the notice', async () => {
    rows.google = [];
    const r = await callSound();
    expect(r.text).toMatch(/no paid sound provider/);
    expect(facts.filter(Boolean).at(-1)).toMatchObject({ kind: 'no-provider', media: 'sound' });
    expect(spent().charges).toEqual([]);
  });
  it('declined: nothing paid, charge released', async () => {
    const p = callSound(); await answer('decline'); const r = await p;
    expect(makeSound).not.toHaveBeenCalled(); expect(spent().charges).toEqual([]); expect(spent().spentUsd).toBe(0); // a released charge leaves no row
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'declined', charged: 'none' });
  });
  it('a refusal releases the charge and says nothing was charged (same words as pictures)', async () => {
    makeSound.mockRejectedValue(new MediaProviderError('refused', 'The request was refused.', 'blocked'));
    const p = callSound(); await answer('approve'); const r = await p;
    expect(r.isError).toBe(true); expect(spent().charges).toEqual([]); expect(spent().spentUsd).toBe(0); // a released charge leaves no row
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'refused', charged: 'none' });
  });
  it('a dropped connection after sending is "may have been charged" at the estimate, never retried', async () => {
    makeSound.mockRejectedValue(new Error('socket hang up'));
    const p = callSound(); await answer('approve'); const r = await p;
    expect(makeSound).toHaveBeenCalledTimes(1);
    expect(spent().charges.map((c) => c.state)).toEqual(['unconfirmed']);
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'unknown', charged: 'maybe', service: 'google' });
  });
  it('Stop after sending is unconfirmed; before sending it is released', async () => {
    makeSound.mockRejectedValue(new MediaAbortError(true));
    const p = callSound(); await answer('approve'); const r = await p;
    expect(spent().charges.map((c) => c.state)).toEqual(['unconfirmed']);
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'stopped', charged: 'maybe' });
  });
  it('a sound made but not saved is still settled, and the line says money moved', async () => {
    runner = makeRunner({ sound: makeSound as any, homeDir: home });
    await fs.writeFile(path.join(cwd, 'Generated Media'), ''); // a file where the folder should go; a read-only folder does not stop writing on Windows
    const p = callSound(); await answer('approve'); const r = await p;
    expect(spent().charges.map((c) => c.state)).toEqual(['settled']);
    expect(parseMediaLine(r.text)).toMatchObject({ kind: 'other', charged: 'yes' });
  });
  it('the limit is checked against the SOUND estimate, so a tight limit stops it before any card', async () => {
    await ledger.init();
    const r = await ledger.reserve(S, 4.9995, 'g1'); expect(r.ok).toBe(true);
    const p = callSound(); await vi.waitFor(() => expect(lastShown()?.kind).toBe('limit'), { timeout: CARD_WAIT_MS, interval: 2 });
    expect(lastShown()).toMatchObject({ media: 'sound' });
    await answer('decline'); await p;
  });
});

// Restarts the whole stack (ledger, ask book, runner) over one real ledger file and checks the limit card shows.
describe('the spending limit holds across closing and reopening the app', () => {
  const DEAD_PID = 2_000_001;
  const ledgerFile = () => path.join(home, '.youcoded', 'media-spend.json');
  /** One "app launch": every in-memory object new, only the file on disk carried over. */
  async function launch(over: { pid: number; isPidAlive: (pid: number) => boolean }) {
    ledger = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null, ...over });
    await ledger.init();
    facts = [];
    asks = new MediaAsks({ publish: (_s, a) => { facts.push(a); } });
    const makeSound = vi.fn(async () => ({ bytes: new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]), mime: 'audio/wav', durationSec: 5, costUsd: 1.2, costComputed: true, approximate: false }));
    runner = makeRunner({ sound: makeSound as any });
    return makeSound;
  }
  const callSound = () => runner.run({ sessionId: S, tool: 'make_sound', args: { text: 'Rain on a tin roof.' }, cwd } as any);

  it('the month of fake spending (pictures, a sound, a crashed charge) is still counted after two restarts, and the limit card stops the next paid call', async () => {
    // ---- Launch 1: allow this chat, then spend $4.80 for real through the runner (3 pictures + 1 sound at $1.20). ----
    await launch({ pid: DEAD_PID, isPidAlive: () => true });
    providers.google.makePicture.mockImplementation(okPicture(1.2));
    const first = call({ prompt: 'one' }); await answer('allow-chat'); expect((await first).text).toMatch(/^Saved/);
    expect((await call({ prompt: 'two' })).text).toMatch(/^Saved/);
    expect((await call({ prompt: 'three' })).text).toMatch(/^Saved/);
    expect((await callSound()).text).toMatch(/^Saved/);
    expect(spent().spentUsd).toBeCloseTo(4.8);
    // The app dies mid-call: a $0.20 request had left (sent) and its owner never came back.
    const lost = await ledger.reserve(S, 0.2, 'g1'); if (!lost.ok) throw new Error('setup: the crash charge should fit');
    await ledger.markSent(S, lost.chargeId);

    // ---- Launch 2: every object new, the first process is dead. ----
    const sound2 = await launch({ pid: 5_000_001, isPidAlive: (pid) => pid !== DEAD_PID });
    providers.google.makePicture.mockClear();
    expect(spent().spentUsd).toBeCloseTo(5.0);            // $4.80 + the maybe-charged $0.20: nothing forgotten
    expect(spent().limitUsd).toBe(5);
    expect(spent().allowChat).toBe(true);                 // so only the LIMIT card can stop the next call
    expect(spent().charges.filter((c) => c.state === 'settled')).toHaveLength(4);
    expect(spent().charges.filter((c) => c.state === 'unconfirmed')).toHaveLength(1);
    const before = await fs.readFile(ledgerFile(), 'utf8');

    // A picture that would cross the limit raises the limit card and charges nothing; declining keeps it that way.
    const pic = call({ prompt: 'four' }); await waitCard();
    expect(open()).toMatchObject({ kind: 'limit', media: 'picture', limit: { spentUsd: 5, limitUsd: 5, options: expect.arrayContaining([10]) } });
    await answer('decline');
    expect((await pic).text).toMatch(/spending limit/);
    // So does a sound.
    const snd = callSound(); await waitCard();
    expect(open()).toMatchObject({ kind: 'limit', media: 'sound' });
    await answer('decline');
    expect((await snd).text).toMatch(/spending limit/);
    expect(providers.google.makePicture).not.toHaveBeenCalled();
    expect(sound2).not.toHaveBeenCalled();
    expect(spent().spentUsd).toBeCloseTo(5.0);
    expect(spent().charges.filter((c) => c.state === 'reserved' || c.state === 'sent')).toEqual([]);
    expect(await fs.readFile(ledgerFile(), 'utf8')).toBe(before); // declining wrote nothing at all

    // ---- Launch 3: closing and reopening again changes nothing. ----
    await launch({ pid: 5_000_002, isPidAlive: () => true });
    expect(spent().spentUsd).toBeCloseTo(5.0);
    expect(spent().limitUsd).toBe(5);
    const again = call({ prompt: 'five' }); await waitCard();
    expect(open()).toMatchObject({ kind: 'limit' });
    await answer('decline'); await again;
    expect(providers.google.makePicture).not.toHaveBeenCalled();
  });
});

it('a made file is dated by this computer\'s day, not the day in London', () => {
  expect(localDay(new Date(2026, 11, 13, 23, 30))).toBe('2026-12-13');
  expect(localDay(new Date(2026, 0, 3, 0, 30))).toBe('2026-01-03');
});
