// Read aloud through a paid cloud voice (card 267 task 9, design §9). Runner steps 0, 2, 3, 5 and 7 with the money card (step 4) left out
// ON PURPOSE: the person's click on Read aloud is the approval. The chat's spending limit still applies (a limit card shows when it would be
// passed), the whole reading is ONE charge, and it is settled at what was actually spoken, so Stop never pays for the rest.
//
// HOW IT STREAMS: the page asks for the text in groups of sentences, one paid request each, and plays them back to back. A group is asked for
// only when the page wants it (`speak` with the next `from`), which is also what lets a paired phone — which can receive no pushed audio —
// use it: every call is an ordinary request with the sound in its answer.
import { randomUUID } from 'crypto';
import type { ProviderConfig } from '../../shared/provider-types';
import type { ReadAloudSettings, TtsSpeakRequest, TtsSpeakResult } from '../../shared/tts-types';
import { MediaProviderError } from './errors';
import { DEFAULT_SOUND_MAKER_ID, estimateSound, getSoundMaker, listSoundMakers, type SoundMaker } from './catalog';
import { choosePayingRow } from './account';
import { formatUsd } from './format';
import type { MediaLedger } from './ledger';
import type { MediaRunner } from './runner';
import type { SoundRequest, SoundResult } from './types';

const SERVICE_TYPE = { google: 'google', openai: 'openai' } as const;
const SERVICE_WORDS = { google: 'Google', openai: 'OpenAI' } as const;
/** WHY small first: the first sound should start quickly; later groups are larger so there are fewer paid requests. */
const FIRST_GROUP_CHARS = 240;
const LATER_GROUP_CHARS = 700;
/** The setting card's sample belongs to no chat; it is counted under this key so it still follows the $5 default limit. */
const SAMPLE_CHAT_KEY = 'settings:read-aloud-sample';
/** A reading nobody has asked more of for this long is ended (settled at what was spoken). */
const IDLE_MS = 90_000;

/** The next group of whole sentences starting at `from`: at least one, up to the size for its place. */
export function groupSentences(sentences: readonly string[], from: number): { from: number; to: number } {
  const limit = from === 0 ? FIRST_GROUP_CHARS : LATER_GROUP_CHARS;
  let to = from; let chars = sentences[from]?.length ?? 0;
  while (to + 1 < sentences.length && chars + 1 + sentences[to + 1].length <= limit) { to++; chars += 1 + sentences[to].length; }
  return { from, to };
}

interface Reading {
  chatKey: string; chargeId: string; maker: SoundMaker; voice: string; key: string; spentUsd: number;
  inFlight: boolean; ended: boolean; timer: ReturnType<typeof setTimeout> | null; sentences: readonly string[];
}

export interface CloudReadDeps {
  runner: Pick<MediaRunner, 'reserveOrAskLimit' | 'failed'>;
  ledger: Pick<MediaLedger, 'init' | 'reserve' | 'markSent' | 'settle' | 'release' | 'markUnconfirmed'>;
  registry: { rowsOfType(type: ProviderConfig['type']): ProviderConfig[]; keyForRow(id: string): Promise<string | undefined> };
  sound: (service: 'openai' | 'google', req: SoundRequest) => Promise<SoundResult>;
  chatKeyOf(sessionId: string): string | null;
  idleMs?: number;
  log?: (level: 'INFO' | 'WARN', msg: string, data?: unknown) => void;
}

export class CloudReadAloud {
  private readings = new Map<string, Reading>();
  constructor(private readonly d: CloudReadDeps) {}

  /** What a cloud read would use right now (maker, voice, paying account), or null when no service has an account. */
  async choose(settings: Pick<ReadAloudSettings, 'makerId' | 'voice'>): Promise<{ maker: SoundMaker; voice: string; row: ProviderConfig; key: string } | null> {
    const order = [settings.makerId, DEFAULT_SOUND_MAKER_ID, ...listSoundMakers().map((m) => m.id)];
    for (const id of order) {
      const maker = id ? getSoundMaker(id) : undefined;
      if (!maker) continue;
      const row = choosePayingRow(null, this.d.registry.rowsOfType(SERVICE_TYPE[maker.service as 'google' | 'openai']));
      const key = row ? await this.d.registry.keyForRow(row.id) : undefined;
      if (!row || !key) continue;
      // WHY the saved voice is used only for the saved maker: a voice name belongs to one service ("nova" is OpenAI's).
      const wanted = maker.id === settings.makerId ? maker.voices.find((v) => v.toLowerCase() === settings.voice?.toLowerCase()) : undefined;
      return { maker, voice: wanted ?? maker.defaultVoice, row, key };
    }
    return null;
  }

  /** Which makers have a saved key right now (the setting card greys out the others). */
  async accounts(): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const m of listSoundMakers()) {
      const row = choosePayingRow(null, this.d.registry.rowsOfType(SERVICE_TYPE[m.service as 'google' | 'openai']));
      out[m.id] = !!row && !!(await this.d.registry.keyForRow(row.id));
    }
    return out;
  }

  async speak(req: TtsSpeakRequest, settings: ReadAloudSettings): Promise<TtsSpeakResult> {
    let r = this.readings.get(req.readId);
    if (!r) {
      const begun = await this.begin(req, settings);
      if ('ok' in begun) return begun;
      r = begun;
    }
    return this.next(req, r);
  }

  /** Steps 0, 2, 3: find the account, estimate, reserve against the limit (the limit card shows if it would pass). */
  private async begin(req: TtsSpeakRequest, settings: ReadAloudSettings): Promise<Reading | Extract<TtsSpeakResult, { ok: false }>> {
    const sentences = req.sentences;
    if (!Array.isArray(sentences) || sentences.length === 0 || sentences.some((s) => typeof s !== 'string')) return { ok: false, error: 'There is nothing to read.', kind: 'failed' };
    const pick = req.sample
      ? await this.choose({ makerId: req.sample.makerId, voice: req.sample.voice })
      : await this.choose(settings);
    if (!pick) return { ok: false, error: 'No cloud voice is connected. Connect a Google or OpenAI key in Cloud providers.', kind: 'no-account' };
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
      // WHY no limit card: it would be drawn in a chat, and a sample belongs to none.
      const c = await this.d.ledger.reserve(chatKey, offer.est.usd, pick.row.id);
      if (!c.ok) return { ok: false, error: 'This sample would pass the spending limit.', kind: 'limit' };
      chargeId = c.chargeId;
    } else {
      const c = await this.d.runner.reserveOrAskLimit({ sessionId: req.sessionId!, tool: 'make_sound', args: {}, cwd: '' }, chatKey, offer as never, text, 'sound');
      if ('result' in c) return { ok: false, error: 'Not read: the chat has reached its spending limit for image, video and audio generation.', kind: c.result.outcome?.kind === 'stopped' ? 'stopped' : 'limit' };
      chargeId = c.chargeId;
    }
    // WHY written before the request leaves: a crash after this point is "may have been charged", never a lost charge.
    try { await this.d.ledger.markSent(chatKey, chargeId); }
    catch (e) { await this.d.ledger.release(chatKey, chargeId).catch(() => {}); return { ok: false, error: `Not read: ${(e as Error)?.message ?? String(e)}. Nothing was charged.`, kind: 'failed' }; }
    const r: Reading = { chatKey, chargeId, maker: pick.maker, voice: pick.voice, key: pick.key, spentUsd: 0, inFlight: false, ended: false, timer: null, sentences };
    this.readings.set(req.readId, r);
    return r;
  }

  /** Step 5 for one group: ONE request, never retried. */
  private async next(req: TtsSpeakRequest, r: Reading): Promise<TtsSpeakResult> {
    const { from, to } = groupSentences(r.sentences, Math.max(0, req.from));
    const text = r.sentences.slice(from, to + 1).join(' ');
    this.touch(req.readId, r);
    r.inFlight = true;
    let sound: SoundResult;
    try {
      sound = await this.d.sound(r.maker.service as 'openai' | 'google', { key: r.key, model: r.maker.model, text, voice: r.voice, fetch: undefined });
    } catch (e) {
      r.inFlight = false;
      return this.failedGroup(req.readId, r, e);
    }
    r.inFlight = false;
    // WHY the estimate when the service gave no price: the group is still paid for; the reading's total stays honest to within the guess.
    r.spentUsd += sound.costUsd ?? estimateSound(r.maker, text).usd;
    const done = to >= r.sentences.length - 1;
    if (done || r.ended) await this.end(req.readId);
    else this.touch(req.readId, r);
    return { ok: true, via: 'cloud', audio: { mime: sound.mime, base64: Buffer.from(sound.bytes).toString('base64') }, from, to, done, voiceLabel: `${SERVICE_WORDS[r.maker.service as 'google' | 'openai']} · ${r.voice}` };
  }

  private async failedGroup(readId: string, r: Reading, e: unknown): Promise<TtsSpeakResult> {
    const user = e instanceof MediaProviderError ? e.message : `The voice service could not read this: ${(e as Error)?.message ?? String(e)}`;
    if (r.spentUsd > 0) {
      // Some was already spoken and paid: settle that. The failed group's own billing is not known, which the sentence says.
      await this.end(readId);
      return { ok: false, kind: 'failed', error: `${user} The part already read was charged (${formatUsd(r.spentUsd)}).` };
    }
    this.clear(readId, r);
    const res = await this.d.runner.failed(r.chatKey, r.chargeId, { maker: r.maker, row: null, est: null } as never, e);
    const maybe = res.outcome?.charged === 'maybe';
    return { ok: false, kind: 'failed', error: `${user} ${maybe ? 'It may have been charged.' : 'Nothing was charged.'}` };
  }

  async stop(readId: string): Promise<void> {
    const r = this.readings.get(readId);
    if (!r) return;
    r.ended = true;
    // A request still on its way settles itself when it comes back (next()).
    if (!r.inFlight) await this.end(readId);
  }

  private async end(readId: string): Promise<void> {
    const r = this.readings.get(readId);
    if (!r) return;
    this.clear(readId, r);
    try {
      if (r.spentUsd > 0) await this.d.ledger.settle(r.chatKey, r.chargeId, r.spentUsd);
      else await this.d.ledger.markUnconfirmed(r.chatKey, r.chargeId);
    } catch (e) { this.d.log?.('WARN', 'read aloud: could not settle a charge', { readId, error: String(e) }); }
  }

  private clear(readId: string, r: Reading) { if (r.timer) clearTimeout(r.timer); r.timer = null; this.readings.delete(readId); }
  /** WHY a timer only while a reading is open (performance rule 2): it ends a reading whose page went away. */
  private touch(readId: string, r: Reading) {
    if (r.timer) clearTimeout(r.timer);
    r.timer = setTimeout(() => { r.ended = true; if (!r.inFlight) void this.end(readId); }, this.d.idleMs ?? IDLE_MS);
    (r.timer as { unref?: () => void }).unref?.();
  }
}

export const newReadId = (): string => `r_${randomUUID().slice(0, 12)}`;
