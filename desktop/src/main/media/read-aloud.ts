// Read aloud through a paid cloud voice. No money card: the click is the approval, but the chat's limit still applies. The whole
// reading is ONE charge, settled at what was spoken, so Stop never pays for the rest.
// The page asks for sentence groups one paid request at a time (which also works for a paired phone, which gets no pushed audio).
import type { ProviderConfig } from '../../shared/provider-types';
import { clampSpeed, type ReadAloudSettings, type TtsSpeakRequest, type TtsSpeakResult, type TtsHelp } from '../../shared/tts-types';
import { MediaAbortError, MediaKeyError, MediaProviderError } from './errors';
import { DEFAULT_SOUND_MAKER_ID, estimateSound, getSoundMaker, listSoundMakers, type SoundMaker } from './catalog';
import { choosePayingRow } from './account';
import { formatUsd } from './format';
import type { MediaLedger } from './ledger';
import type { MediaRunner } from './runner';
import type { SoundRequest, SoundResult } from './types';

const SERVICE_TYPE = { google: 'google', openai: 'openai', openrouter: 'openrouter' } as const;
const SERVICE_WORDS = { google: 'Google', openai: 'OpenAI', openrouter: 'OpenRouter' } as const;
type SoundService = keyof typeof SERVICE_TYPE;
/** Small first, so sound starts quickly. */
const FIRST_GROUP_CHARS = 240;
const LATER_GROUP_CHARS = 700;
/** The settings sample belongs to no chat but keeps the $5 default limit. */
const SAMPLE_CHAT_KEY = 'settings:read-aloud-sample';
/** An idle reading is ended and settled. */
const IDLE_MS = 90_000;
const STOPPED: Extract<TtsSpeakResult, { ok: false }> = { ok: false, kind: 'stopped', error: 'Stopped.' };
const BUSY: Extract<TtsSpeakResult, { ok: false }> = { ok: false, kind: 'failed', error: 'The last part is still being made.' };
const OUT_OF_PLACE: Extract<TtsSpeakResult, { ok: false }> = { ok: false, kind: 'failed', error: 'That part of the message was already read.' };
const OVER_BUDGET: Extract<TtsSpeakResult, { ok: false }> = { ok: false, kind: 'limit', error: 'Not read: this reading has reached what was set aside for it.' };

/** At least one whole sentence. */
export function groupSentences(sentences: readonly string[], from: number): { from: number; to: number } {
  const limit = from === 0 ? FIRST_GROUP_CHARS : LATER_GROUP_CHARS;
  let to = from; let chars = sentences[from]?.length ?? 0;
  while (to + 1 < sentences.length && chars + 1 + sentences[to + 1].length <= limit) { to++; chars += 1 + sentences[to].length; }
  return { from, to };
}

interface Reading {
  chatKey: string; chargeId: string; rowId: string; maker: SoundMaker; voice: string; key: string; spentUsd: number;
  /** Held for the whole reading; spending may pass it by one group. */
  reservedUsd: number;
  /** The only place the next request may start. */
  nextFrom: number;
  /** Ended by the idle timer: the page may still be paused. */
  idled?: boolean;
  inFlight: boolean; ended: boolean; timer: ReturnType<typeof setTimeout> | null; sentences: readonly string[];
}

/** Paused readings remembered at once (a number each). */
const IDLED_KEEP = 100;
/** Stop and a request can cross in either order; a late one must not restart a stopped reading. */
const STOPPED_KEEP_MS = 10 * 60 * 1000;

function helpFor(e: unknown): TtsHelp | undefined {
  if (e instanceof MediaKeyError) return 'providers';
  return e instanceof MediaProviderError && e.kind === 'out-of-credit' && e.billingUrl ? { billingUrl: e.billingUrl } : undefined;
}

/** The service plainly rejected it, so nothing was billed. */
function definitelyNotBilled(e: unknown): boolean {
  if (!(e instanceof MediaProviderError)) return false;
  if (e.kind === 'refused' || e.kind === 'out-of-credit' || e.kind === 'not-set-up' || e.kind === 'busy') return true;
  const m = /^HTTP (\d{3})/.exec(e.serviceDetail);
  const status = m ? Number(m[1]) : 0;
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

export interface CloudReadDeps {
  runner: Pick<MediaRunner, 'reserveOrAskLimit' | 'failed'>;
  ledger: Pick<MediaLedger, 'init' | 'reserve' | 'markSent' | 'settle' | 'release' | 'markUnconfirmed'>;
  registry: { rowsOfType(type: ProviderConfig['type']): ProviderConfig[]; keyForRow(id: string): Promise<string | undefined> };
  sound: (service: SoundService, req: SoundRequest) => Promise<SoundResult>;
  chatKeyOf(sessionId: string): string | null;
  idleMs?: number;
  log?: (level: 'INFO' | 'WARN', msg: string, data?: unknown) => void;
}

export class CloudReadAloud {
  private readings = new Map<string, Reading>();
  private stopped = new Map<string, number>();
  /** Readings still setting up. */
  private beginning = new Set<string>();
  /** So Stop also clears a waiting limit card. */
  private beginAborts = new Map<string, AbortController>();
  /** Where an idle-ended reading stopped, so Play resumes there as a new charge. Kept however long the pause
   *  lasts (the page only asks again on Play); Stop drops it, and the oldest go past IDLED_KEEP. */
  private idledAt = new Map<string, number>();
  constructor(private readonly d: CloudReadDeps) {}

  /** Null when no service has an account. */
  async choose(settings: Pick<ReadAloudSettings, 'makerId' | 'voice'>): Promise<{ maker: SoundMaker; voice: string; row: ProviderConfig; key: string } | null> {
    const order = [settings.makerId, DEFAULT_SOUND_MAKER_ID, ...listSoundMakers().map((m) => m.id)];
    for (const id of order) {
      const maker = id ? getSoundMaker(id) : undefined;
      if (!maker) continue;
      const row = choosePayingRow(null, this.d.registry.rowsOfType(SERVICE_TYPE[maker.service as SoundService]));
      const key = row ? await this.d.registry.keyForRow(row.id) : undefined;
      if (!row || !key) continue;
      // A voice name belongs to one service.
      const wanted = maker.id === settings.makerId ? maker.voices.find((v) => v.toLowerCase() === settings.voice?.toLowerCase()) : undefined;
      return { maker, voice: wanted ?? maker.defaultVoice, row, key };
    }
    return null;
  }

  /** Makers with a saved key. */
  async accounts(): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const m of listSoundMakers()) {
      const row = choosePayingRow(null, this.d.registry.rowsOfType(SERVICE_TYPE[m.service as SoundService]));
      out[m.id] = !!row && !!(await this.d.registry.keyForRow(row.id));
    }
    return out;
  }

  async speak(req: TtsSpeakRequest, settings: ReadAloudSettings): Promise<TtsSpeakResult> {
    this.pruneStopped();
    if (this.stopped.has(req.readId)) return STOPPED;
    let r = this.readings.get(req.readId);
    if (!r) {
      // Two set-ups would hold two charges.
      if (this.beginning.has(req.readId)) return BUSY;
      // Only the remembered place may start part-way.
      const idled = this.idledAt.get(req.readId);
      if (req.from !== 0 && idled !== req.from) return OUT_OF_PLACE;
      // Forgotten only once the resume starts, so a declined Play can be pressed again.
      this.beginning.add(req.readId);
      let begun: Reading | Extract<TtsSpeakResult, { ok: false }>;
      const ac = new AbortController(); this.beginAborts.set(req.readId, ac);
      try { begun = await this.begin(req, settings, ac.signal); } finally { this.beginning.delete(req.readId); this.beginAborts.delete(req.readId); }
      if ('ok' in begun) return begun;
      r = begun; this.idledAt.delete(req.readId);
      // Stop may have arrived during set-up.
      if (this.stopped.has(req.readId)) { await this.releaseUnused(req.readId, r); return STOPPED; }
    }
    return this.next(req, r);
  }

  private pruneStopped() {
    const cut = Date.now() - STOPPED_KEEP_MS;
    for (const [id, at] of this.stopped) if (at < cut) this.stopped.delete(id);
  }
  private async releaseUnused(readId: string, r: Reading) {
    this.clear(readId, r);
    await this.d.ledger.release(r.chatKey, r.chargeId).catch(() => {}); // benign: releasing a charge hold; the ledger repairs an unreleased hold on its next check
  }

  /** Account, estimate, reserve against the limit. */
  private async begin(req: TtsSpeakRequest, settings: ReadAloudSettings, signal?: AbortSignal): Promise<Reading | Extract<TtsSpeakResult, { ok: false }>> {
    const sentences = req.sentences;
    if (!Array.isArray(sentences) || sentences.length === 0 || sentences.some((s) => typeof s !== 'string')) return { ok: false, error: 'There is nothing to read.', kind: 'failed' };
    const pick = req.sample
      ? await this.choose({ makerId: req.sample.makerId, voice: req.sample.voice })
      : await this.choose(settings);
    if (!pick) return { ok: false, error: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.', kind: 'no-account', help: 'providers' };
    let chatKey: string | null;
    if (req.sample) chatKey = SAMPLE_CHAT_KEY;
    else {
      chatKey = typeof req.sessionId === 'string' ? this.d.chatKeyOf(req.sessionId) : null;
      if (!chatKey) return { ok: false, error: 'This chat is not ready for a cloud voice yet. Try again in a moment.', kind: 'failed' };
    }
    try { await this.d.ledger.init(); } catch (e) { return { ok: false, error: `The spending record could not be read, so nothing was read or charged. ${(e as Error)?.message ?? ''}`.trim(), kind: 'failed' }; }
    const text = sentences.slice(Math.max(0, req.from)).join(' ');
    const offer = { maker: pick.maker, row: pick.row, voice: pick.voice, est: estimateSound(pick.maker, text) };
    let chargeId: string;
    if (req.sample) {
      // No limit card: a sample has no chat to draw it in.
      const c = await this.d.ledger.reserve(chatKey, offer.est.usd, pick.row.id);
      if (!c.ok) return { ok: false, error: 'This sample would pass the spending limit.', kind: 'limit' };
      chargeId = c.chargeId;
    } else {
      const c = await this.d.runner.reserveOrAskLimit({ sessionId: req.sessionId!, tool: 'make_sound', args: {}, cwd: '', signal }, chatKey, offer as never, text, 'sound');
      if ('result' in c) return { ok: false, error: 'Not read: the chat has reached its spending limit for image, video and audio generation.', kind: c.result.outcome?.kind === 'stopped' ? 'stopped' : 'limit' };
      chargeId = c.chargeId;
    }
    // Before the request leaves, so a crash is "may have been charged".
    try { await this.d.ledger.markSent(chatKey, chargeId); }
    catch (e) { await this.d.ledger.release(chatKey, chargeId).catch(() => {}); return { ok: false, error: `Not read: ${(e as Error)?.message ?? String(e)}. Nothing was charged.`, kind: 'failed' }; } // benign: releasing a charge hold; the ledger repairs an unreleased hold on its next check, and the real error is returned
    const r: Reading = { chatKey, chargeId, rowId: pick.row.id, maker: pick.maker, voice: pick.voice, key: pick.key, spentUsd: 0, reservedUsd: offer.est.usd, nextFrom: req.from, inFlight: false, ended: false, timer: null, sentences };
    this.readings.set(req.readId, r);
    return r;
  }

  /** ONE request per group, never retried. */
  private async next(req: TtsSpeakRequest, r: Reading): Promise<TtsSpeakResult> {
    // Before anything is paid.
    if (this.stopped.has(req.readId) || r.ended) return STOPPED;
    if (r.inFlight) return BUSY;
    if (req.from !== r.nextFrom) return OUT_OF_PLACE;
    // Spending passes the hold by one group at most.
    if (r.spentUsd >= r.reservedUsd + estimateSound(r.maker, 'x'.repeat(LATER_GROUP_CHARS)).usd) return OVER_BUDGET;
    const { from, to } = groupSentences(r.sentences, r.nextFrom);
    const text = r.sentences.slice(from, to + 1).join(' ');
    this.touch(req.readId, r);
    r.inFlight = true;
    let sound: SoundResult;
    try {
      sound = await this.d.sound(r.maker.service as 'openai' | 'google', { key: r.key, model: r.maker.model, text, voice: r.voice, speed: clampSpeed(req.speed), fetch: undefined });
    } catch (e) {
      r.inFlight = false;
      return this.failedGroup(req.readId, r, e, text);
    }
    r.inFlight = false;
    r.nextFrom = to + 1;
    // No price given: count the estimate.
    r.spentUsd += sound.costUsd ?? estimateSound(r.maker, text).usd;
    const done = to >= r.sentences.length - 1;
    if (done || r.ended) await this.end(req.readId);
    else this.touch(req.readId, r);
    return { ok: true, via: 'cloud', audio: { mime: sound.mime, base64: Buffer.from(sound.bytes).toString('base64') }, from, to, done, voiceLabel: `${SERVICE_WORDS[r.maker.service as SoundService]} · ${r.voice}` };
  }

  private async failedGroup(readId: string, r: Reading, e: unknown, text: string): Promise<TtsSpeakResult> {
    const user = e instanceof MediaAbortError && e.timedOut ? 'The voice service did not answer within 5 minutes.' : e instanceof MediaProviderError ? e.message : `The voice service could not read this: ${(e as Error)?.message ?? String(e)}`;
    if (r.spentUsd > 0) {
      // Settle what was spoken; unless plainly refused, the failed part gets its own "may have been charged" charge.
      const spent = r.spentUsd;
      const maybe = !definitelyNotBilled(e);
      const chatKey = r.chatKey, rowId = r.rowId;
      const est = estimateSound(r.maker, text).usd;
      await this.end(readId);
      if (maybe) await this.recordMaybe(chatKey, rowId, est);
      return { ok: false, kind: 'failed', help: helpFor(e), error: `${user} The part already read was charged (${formatUsd(spent)}).${maybe ? ' The part that failed may have been charged too.' : ''}` };
    }
    this.clear(readId, r);
    const res = await this.d.runner.failed(r.chatKey, r.chargeId, { maker: r.maker, row: null, est: null } as never, e);
    const maybe = res.outcome?.charged === 'maybe';
    return { ok: false, kind: 'failed', help: helpFor(e), error: `${user} ${maybe ? 'It may have been charged.' : 'Nothing was charged.'}` };
  }

  /** Reserved, sent, then unconfirmed, so Clear can remove exactly it. */
  private async recordMaybe(chatKey: string, rowId: string, usd: number) {
    try {
      const c = await this.d.ledger.reserve(chatKey, usd, rowId);
      if (!c.ok) return;
      await this.d.ledger.markSent(chatKey, c.chargeId);
      await this.d.ledger.markUnconfirmed(chatKey, c.chargeId);
    } catch (e) { this.d.log?.('WARN', 'read aloud: could not record a possible charge', { error: String(e) }); }
  }

  async stop(readId: string): Promise<void> {
    this.stopped.set(readId, Date.now());
    this.idledAt.delete(readId);
    this.beginAborts.get(readId)?.abort();
    const r = this.readings.get(readId);
    if (!r) return;
    r.ended = true;
    // A request in flight settles itself (next()).
    if (!r.inFlight) await this.end(readId);
  }

  private async end(readId: string): Promise<void> {
    const r = this.readings.get(readId);
    if (!r) return;
    this.clear(readId, r);
    if (r.idled && r.nextFrom < r.sentences.length) {
      this.idledAt.set(readId, r.nextFrom);
      if (this.idledAt.size > IDLED_KEEP) this.idledAt.delete(this.idledAt.keys().next().value!);
    }
    try {
      if (r.spentUsd > 0) await this.d.ledger.settle(r.chatKey, r.chargeId, r.spentUsd);
      else await this.d.ledger.markUnconfirmed(r.chatKey, r.chargeId);
    } catch (e) { this.d.log?.('WARN', 'read aloud: could not settle a charge', { readId, error: String(e) }); }
  }

  private clear(readId: string, r: Reading) { if (r.timer) clearTimeout(r.timer); r.timer = null; this.readings.delete(readId); }
  /** Only while a reading is open: ends one whose page went away. */
  private touch(readId: string, r: Reading) {
    if (r.timer) clearTimeout(r.timer);
    r.timer = setTimeout(() => { r.ended = true; r.idled = true; if (!r.inFlight) void this.end(readId); }, this.d.idleMs ?? IDLE_MS);
    (r.timer as { unref?: () => void }).unref?.();
  }
}
