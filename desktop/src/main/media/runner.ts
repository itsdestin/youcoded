// The ONE media runner for both chat kinds (native `make_picture` tool; Claude Code's relay).
//   0. chat key            3. RESERVE against the limit      6. save, AI label, record
//   1. Full Auto gate      4. money card                     7. settle at the real cost
//   2. estimate            5. ONE paid call, never retried
// Every charge decision lives here: release only when nothing could have been billed, settle when a result came back, else
// "unconfirmed".
import { promises as fs } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { ProviderConfig } from '../../shared/provider-types';
import { createHash } from 'crypto';
import type { MediaAskMaker, MediaOutcomeLine } from '../../shared/media-types';
import { formatMediaLine } from '../../shared/media-outcome';
import { shortMakerName } from '../../shared/media-names';
import { MediaAbortError, MediaProviderError, MediaKeyError } from './errors';
import { DEFAULT_MAKER_ID, DEFAULT_SOUND_MAKER_ID, clampDuration, estimate, estimateSound, estimateVideo, getMaker, getSoundMaker, getVideoMaker, listMakers, listSoundMakers, listVideoMakers, makerIds, soundMakerIds, videoMakerIds, type Maker, type OrModel, type SoundMaker, type VideoMaker } from './catalog';
import { choosePayingRow } from './account';
import { formatUsd, localDay } from './format';
import { readImageInfo } from './image-size';
import type { PictureAspect, PictureRequest, PictureResult, SoundRequest, SoundResult, VideoJob, VideoProvider, VideoStartRequest } from './types';
import type { MediaJobs } from './jobs';
import type { MediaAsks, AskOutcome } from './ask';
import type { MediaLedger } from './ledger';
import type { MediaPrefsStore } from './prefs';
import type { LabelKind, LabelResult } from './label';

type MediaToolName = 'make_picture' | 'make_sound' | 'make_video';

/** The owner's approved sentence, returned verbatim by the first media call in Full Auto. */
export const FULL_AUTO_BOUNCE =
  'Has the user explicitly approved the use of image/video/audio generation tools, and have you discussed scope/model/cost preferences? ' +
  'If so, you may re-attempt your generation request now. Otherwise, please take a moment to check in with the user before utilizing generation tools.';
/** Bounce marker when no message from the person is known yet. */
const BOUNCE_WITHOUT_MESSAGE = '(none)';

const ASPECTS: readonly PictureAspect[] = ['1:1', '16:9', '9:16', '4:3', '3:4'];
const SHAPE_WORDS: Record<PictureAspect, string> = { '1:1': 'square', '16:9': 'wide', '9:16': 'tall', '4:3': 'landscape', '3:4': 'portrait' };
const SERVICE_WORDS = { google: 'Google', openai: 'OpenAI', openrouter: 'OpenRouter' } as const;
const SERVICE_TYPE = { google: 'google', openai: 'openai', openrouter: 'openrouter' } as const;
const MAX_EDIT_BYTES = 20 * 1024 * 1024;

export interface FullAutoInput { isClaude: boolean; /** native: the host's mode; Claude Code: the scraped one. */ mode: string | null; /** Claude Code's own hook `permission_mode`, if any hook has said one. */ hookMode: string | null }
/** Native: 'full-auto'. Claude Code: scraped `bypass` AND the last hook's permission_mode (if any) agrees; the scrape can lag. */
export function isMediaFullAuto(i: FullAutoInput): boolean {
  if (!i.isClaude) return i.mode === 'full-auto';
  if (i.mode !== 'bypass') return false;
  return i.hookMode === null || i.hookMode === 'bypassPermissions';
}

export interface MediaRunRequest {
  sessionId: string;
  tool: MediaToolName;
  args: Record<string, unknown>;
  cwd: string;
  /** `cwd` is a stand-in: "inside the project" cannot be decided, so an edit always asks. */
  cwdUnknown?: boolean;
  /** The row a native chat runs on. */
  chatRowId?: string | null;
  signal?: AbortSignal;
}
/** `outcome` becomes the machine line appended to `text` (shared/media-types.ts). */
export interface MediaRunResult { text: string; isError?: boolean; mediaId?: string; outcome?: MediaOutcomeLine }

type PictureProvider = { makePicture(req: PictureRequest): Promise<PictureResult> };
export interface MediaRunnerDeps {
  ledger: Pick<MediaLedger, 'init' | 'view' | 'reserve' | 'markSent' | 'settle' | 'release' | 'markUnconfirmed' | 'setAllowChat' | 'setLimit' | 'limitOptions' | 'setBounce' | 'recordFile'>;
  asks: Pick<MediaAsks, 'ask' | 'notice'>;
  prefs: Pick<MediaPrefsStore, 'get' | 'update'>;
  chatKeyOf(sessionId: string): string | null;
  registry: { rowsOfType(type: ProviderConfig['type']): ProviderConfig[]; keyForRow(id: string): Promise<string | undefined> };
  orModels: { get(): Promise<OrModel[] | null> };
  session: { fullAutoInput(sessionId: string): FullAutoInput; humanUserUuid(sessionId: string): string | undefined };
  providers: Record<'google' | 'openai' | 'openrouter', PictureProvider>;
  writeLabel: (file: string, kind: LabelKind, info: { maker: string; madeAt: string }) => Promise<LabelResult>;
  /** Absent = make_sound unavailable. */
  sound?: (service: 'openai' | 'google' | 'openrouter', req: SoundRequest) => Promise<SoundResult>;
  /** Absent = make_video unavailable. */
  video?: { startVideo(req: VideoStartRequest & { provider: VideoProvider }): Promise<VideoJob> };
  jobs?: Pick<MediaJobs, 'start' | 'reserve' | 'discard'>;
  homeDir: string;
  now?: () => Date;
  fetch?: typeof fetch;
  log?: (level: 'INFO' | 'WARN', msg: string, data?: unknown) => void;
}

interface HeldCharge { chatKey: string | null; chargeId: string | null }
interface Offer { maker: Maker; /** Sound: the voice THIS maker will use. */ voice?: string; row: ProviderConfig; est: ReturnType<typeof estimate>; accountLabel?: string; /** Video: the length THIS maker will make (it rounds the request to what it allows). */ durationSec?: number }
// Every result carries an outcome line; `other` = plain tool card.
const OTHER: MediaOutcomeLine = { kind: 'other', charged: 'none' };
const err = (text: string, outcome: MediaOutcomeLine = OTHER): MediaRunResult => ({ text, isError: true, outcome });
// A cue to stop, not an error card.
const notDone = (text: string, outcome: MediaOutcomeLine = OTHER): MediaRunResult => ({ text, outcome });

export class MediaRunner {
  private ready: Promise<void> | null = null;
  /** "Allow for this chat" pressed but not yet written; queued asks read it. */
  private readonly allowNow = new Set<string>();
  /** Chats THIS process bounced: an earlier run's bounce proves nothing about messages since. */
  private readonly bouncedHere = new Set<string>();
  constructor(private readonly d: MediaRunnerDeps) {}
  private log(level: 'INFO' | 'WARN', msg: string, data?: unknown) { try { this.d.log?.(level, msg, data); } catch { /* benign: logging must not matter */ } }

  /** Calls refuse until the ledger loads; a failure is retried next call. */
  private ensureReady(): Promise<void> {
    if (!this.ready) this.ready = this.d.ledger.init().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }

  async run(req: MediaRunRequest): Promise<MediaRunResult> {
    // A throw between reserve and sent would leave a charge counting against the limit; released unless markSent succeeded.
    const held: HeldCharge = { chatKey: null, chargeId: null };
    try { return withLine(await this.runInner(req, held)); }
    catch (e) {
      if (held.chatKey && held.chargeId) await this.safeRelease(held.chatKey, held.chargeId);
      return withLine(err(`The ${req.tool} call failed before anything was sent: ${(e as Error)?.message ?? String(e)}`));
    }
  }

  private async runInner(req: MediaRunRequest, held: HeldCharge): Promise<MediaRunResult> {
    const { sessionId, signal } = req;
    // An unknown tool name must never reach the picture path.
    if (req.tool !== 'make_picture' && req.tool !== 'make_sound' && req.tool !== 'make_video') return err(`Unknown tool ${JSON.stringify(String(req.tool)).slice(0, 60)}: nothing was made or charged.`);
    // Video parses its own arguments.
    const args = req.tool !== 'make_picture' ? ({ prompt: '', aspect: '1:1' } as ParsedArgs) : parseArgs(req.args);
    if ('error' in args) return err(args.error);

    // 0. chat key
    const chatKey = this.d.chatKeyOf(sessionId);
    if (!chatKey) return err('Not done: this chat is not ready for paid making yet (its conversation id is not known). Try again in a moment.');
    try { await this.ensureReady(); }
    catch (e) { return err(`Not done: the spending record could not be read, so nothing was made or charged. ${(e as Error)?.message ?? ''}`.trim()); }

    // 1. Full Auto gate
    let skipCard = false;
    if (isMediaFullAuto(this.d.session.fullAutoInput(sessionId))) {
      const stored = this.d.ledger.view(chatKey).bounceUuid;
      const human = this.d.session.humanUserUuid(sessionId);
      // Also bounce if this process has not: an old stored id could match a replayed message.
      if (stored === null || !this.bouncedHere.has(chatKey)) {
        await this.d.ledger.setBounce(chatKey, human ?? BOUNCE_WITHOUT_MESSAGE);
        this.bouncedHere.add(chatKey);
        return { text: FULL_AUTO_BOUNCE };
      }
      // Defined and different = a new message since the bounce.
      if (!human || human === stored) return { text: FULL_AUTO_BOUNCE };
      skipCard = true;
    }

    if (req.tool === 'make_video') return this.runVideo(req, held, chatKey, skipCard);
    if (req.tool === 'make_sound') return this.runSound(req, held, chatKey, skipCard);

    // 2. makers and prices
    const orModels = await this.d.orModels.get();
    const offers = await this.offers(args, orModels, req.chatRowId);
    if (offers.length === 0) return this.noProvider(req, args);
    const prefs = await this.d.prefs.get();
    let offer: Offer | undefined;
    if (args.maker) {
      offer = offers.find((o) => o.maker.id === args.maker);
      if (!offer) return err(`Maker "${args.maker}" is not available here. Pick from: ${offers.map((o) => o.maker.id).join(', ')}.`);
    } else {
      offer = offers.find((o) => o.maker.id === prefs.lastMaker.picture) ?? offers.find((o) => o.maker.id === DEFAULT_MAKER_ID) ?? offers[0];
    }

    let edit: { bytes: Uint8Array; mime: string; path: string; mediaId?: string; external?: boolean } | null = null;
    if (args.editImage) {
      const r = await readEditImage(args.editImage, req.cwd);
      if ('error' in r) return err(r.error);
      edit = r;
      // The source is indexed (kind 'reference') so the card shows a thumbnail by id and no window gets the path.
      try {
        const real = await fs.realpath(r.path);
        const id = 'm_' + createHash('sha256').update(`${chatKey}\0${real}`).digest('hex').slice(0, 16);
        await this.d.ledger.recordFile(id, { path: real, kind: 'reference', chatKey, name: path.basename(real), mime: r.mime });
        edit.mediaId = id;
      } catch (e) { this.log('WARN', 'media: could not index the picture being edited', { error: String(e) }); }
    }

    // 3 + 4. RESERVE, then the money card (shared with video)
    const reserved = await this.approveAndReserve(req, chatKey, held, skipCard, offers, offer, args.prompt, 'picture', SHAPE_WORDS[args.aspect], edit, !!edit && (!!edit.external || !!req.cwdUnknown));
    if ('result' in reserved) return reserved.result;
    offer = reserved.offer; const chargeId = reserved.chargeId;
    const ledger = this.d.ledger;
    await this.d.prefs.update({ lastMaker: { picture: offer.maker.id } }).catch(() => {}); // benign: remembering the last-used maker is a nicety

    // 5. the paid request
    const key = await this.d.registry.keyForRow(offer.row.id);
    if (!key) { await this.safeRelease(chatKey, chargeId); return err(`Not done: no saved key was found for the ${offer.row.label} account. Nothing was charged.`); }
    if (signal?.aborted) { await this.safeRelease(chatKey, chargeId); return err('Canceled: the user stopped this before anything was sent. Nothing was charged.', { kind: 'stopped', charged: 'none' }); }
    // Before the request leaves, so a crash is "unconfirmed".
    await ledger.markSent(chatKey, chargeId); // if this throws, `held` still tracks the charge and run() releases it
    held.chargeId = null; // sent: from here the failure paths below own it (settle / release / unconfirmed)
    let picture: PictureResult;
    try {
      picture = await this.d.providers[offer.maker.service].makePicture({
        key, model: offer.maker.model, prompt: args.prompt, aspect: args.aspect, signal, fetch: this.d.fetch,
        ...(edit ? { inputImage: { bytes: edit.bytes, mime: edit.mime } } : {}),
      });
    } catch (e) {
      return this.failed(chatKey, chargeId, offer, e);
    }

    // Settle even if saving fails: the service was paid.
    const cost = picture.costUsd ?? offer.est.usd;
    const costKnown = picture.costUsd !== undefined || offer.est.known;
    let saved: Awaited<ReturnType<MediaRunner['save']>>;
    try {
      saved = await this.save(req, chatKey, offer, args.prompt, picture, cost, costKnown);
    } catch (e) {
      await this.safeSettle(chatKey, chargeId, cost);
      return err(`The picture was made and charged (${costKnown ? formatUsd(cost) : 'price unknown'}) but could not be saved: ${(e as Error)?.message ?? String(e)}`, { kind: 'other', charged: 'yes', service: offer.maker.service });
    }
    await this.safeSettle(chatKey, chargeId, cost);
    const tail = saved.labelled ? '' : ` No AI label could be written into the file (${saved.labelReason}).`;
    return { text: `Saved ${saved.name}; cost ${costKnown ? formatUsd(cost) : 'price unknown'}; media id ${saved.mediaId}.${tail}\nFolder: ${saved.dir}`, mediaId: saved.mediaId, outcome: { kind: 'picture', charged: 'yes', id: saved.mediaId, service: offer.maker.service } };
  }

  /** Reserve against the limit, then the money card; the offer may change with the maker. */
  private async approveAndReserve(
    req: MediaRunRequest, chatKey: string, held: HeldCharge, skipCard: boolean, offers: Offer[], first: Offer, prompt: string,
    media: 'picture' | 'sound' | 'video', shape: string, edit?: { path: string; mediaId?: string } | null, forceCard = false,
  ): Promise<{ offer: Offer; chargeId: string } | { result: MediaRunResult }> {
    const { sessionId, signal } = req;
    let offer = first;
    let charge = await this.reserveOrAskLimit(req, chatKey, offer, prompt, media);
    if ('result' in charge) return charge;
    let chargeId = charge.chargeId;
    held.chatKey = chatKey; held.chargeId = chargeId;
    const ledger = this.d.ledger;
    // Security: forceCard beats Allow for this chat AND Full Auto. A file from OUTSIDE the project would be uploaded, so each is a fresh yes.
    const allowed = () => !forceCard && (this.allowNow.has(chatKey) || ledger.view(chatKey).allowChat);
    if (forceCard || (!skipCard && !allowed())) {
      const outcome = await this.d.asks.ask(sessionId, {
        fact: {
          kind: 'approve', media, prompt, makerId: offer.maker.id, shape,
          makers: offers.map(toAskMaker), // WHY outside + folder only on a forced card: the person is being asked to send a file from beyond this chat's project, so the card says where it is
          // (a folder to read, never the file path or a way to open it) and the card hides "Allow for this chat", which cannot apply.
          ...(edit ? { edit: { name: path.basename(edit.path), ...(edit.mediaId ? { mediaId: edit.mediaId } : {}), ...(forceCard ? { outside: true, folder: path.dirname(edit.path) } : {}) } } : {}),
        },
        makerIds: offers.map((o) => o.maker.id), skip: allowed, signal,
        onAnswered: (o) => { if (o.choice === 'allow-chat') this.allowNow.add(chatKey); },
      });
      const stop = await this.afterCard(outcome, chatKey, chargeId);
      if (stop) return { result: stop };
      if (outcome.kind === 'answered') {
        // A failed write must not leave later calls skipping their card.
        if (outcome.choice === 'allow-chat') { try { await ledger.setAllowChat(chatKey, true); } finally { this.allowNow.delete(chatKey); } }
        const chosen = outcome.maker ? offers.find((o) => o.maker.id === outcome.maker) : undefined;
        if (chosen && chosen.maker.id !== offer.maker.id) {
          // A new maker has its own price: check the limit again.
          await ledger.release(chatKey, chargeId);
          held.chargeId = null; // released: only now is nothing held (a failed release leaves it tracked for the catch)
          offer = chosen;
          charge = await this.reserveOrAskLimit(req, chatKey, offer, prompt, media);
          if ('result' in charge) return charge;
          chargeId = charge.chargeId;
          held.chargeId = chargeId;
        }
      }
    }
    return { offer, chargeId };
  }

  // ---- video ----
  private async runVideo(req: MediaRunRequest, held: HeldCharge, chatKey: string, skipCard: boolean): Promise<MediaRunResult> {
    const { signal } = req;
    if (!this.d.video || !this.d.jobs) return err('make_video is not available yet.');
    const args = parseVideoArgs(req.args);
    if ('error' in args) return err(args.error);
    const offers = await this.videoOffers(args, req.chatRowId);
    if (offers.length === 0) return this.noProvider(req, args, 'video');
    const prefs = await this.d.prefs.get();
    let offer: Offer | undefined;
    if (args.maker) {
      offer = offers.find((o) => o.maker.id === args.maker);
      if (!offer) return err(`Maker "${args.maker}" is not available here. Pick from: ${offers.map((o) => o.maker.id).join(', ')}.`);
    } else offer = offers.find((o) => o.maker.id === prefs.lastMaker.video) ?? offers[0];

    const reserved = await this.approveAndReserve(req, chatKey, held, skipCard, offers, offer, args.prompt, 'video', `${args.aspect === '9:16' ? 'tall' : 'wide'}, ${offer.durationSec} seconds`);
    if ('result' in reserved) return reserved.result;
    offer = reserved.offer; const chargeId = reserved.chargeId;
    await this.d.prefs.update({ lastMaker: { video: offer.maker.id } }).catch(() => {}); // benign: remembering the last-used maker is a nicety

    const key = await this.d.registry.keyForRow(offer.row.id);
    if (!key) { await this.safeRelease(chatKey, chargeId); return err(`Not done: no saved key was found for the ${offer.row.label} account. Nothing was charged.`); }
    if (signal?.aborted) { await this.safeRelease(chatKey, chargeId); return err('Canceled: the user stopped this before anything was sent. Nothing was charged.', { kind: 'stopped', charged: 'none' }); }
    // Made before the paid request so the provisional and final rows agree.
    const now = (this.d.now ?? (() => new Date()))();
    const home = path.resolve(this.d.homeDir);
    const dir = path.resolve(req.cwd) === home ? path.join(home, 'Pictures', 'YouCoded') : path.join(path.resolve(req.cwd), 'Generated Media');
    const mediaId = 'm_' + randomUUID().replace(/-/g, '').slice(0, 16);
    const svc = offer.maker.service;
    const row = {
      id: mediaId, chargeId, account: offer.row.id, estimate: offer.est.usd, chatKey, provider: (svc === 'google' ? 'google' : 'openrouter') as VideoProvider, jobId: '', model: offer.maker.model,
      durationSec: offer.durationSec!, dir, stem: `${localDay(now)} ${shortWords(args.prompt, 'video')}`, maker: offer.maker.label, service: svc, startedAt: now.getTime(),
    };
    // A row with no job id before the POST: if the app dies mid-call the next one still shows "may have been charged".
    try { await this.d.jobs.reserve(row); }
    catch { await this.safeRelease(chatKey, chargeId); return err('Not done: this app could not note the video before starting it. Nothing was charged.'); }
    // Sent before the POST. Discard on failure, or the row reads as a video "being made" until restart.
    try { await this.d.ledger.markSent(chatKey, chargeId); }
    catch (e) { await this.d.jobs.discard(chatKey, mediaId).catch(() => {}); throw e; } // benign: the original error is rethrown on this line; discarding the job row is best effort
    held.chargeId = null;
    let job: VideoJob;
    try {
      // The ONE paid request, never retried (providers/video.ts).
      job = await this.d.video.startVideo({ provider: row.provider, key, model: offer.maker.model, prompt: args.prompt, aspect: args.aspect, durationSec: offer.durationSec!, signal, fetch: this.d.fetch });
    } catch (e) { await this.d.jobs.discard(chatKey, mediaId); return this.failed(chatKey, chargeId, offer, e); }

    // Record it so the poller (or the next app) finishes it.
    try {
      await this.d.jobs.start({ ...row, provider: job.provider, jobId: job.jobId, model: job.model, durationSec: job.durationSec, ...(job.videoUri ? { videoUri: job.videoUri } : {}) });
    } catch (e) {
      // Unrecorded, nothing can finish it.
      await this.safeUnconfirmed(chatKey, chargeId);
      return err(`The video was started but this app could not keep track of it (${(e as Error)?.message ?? String(e)}). It may have been charged — check your ${SERVICE_WORDS[svc]} account. Do not start another unless the user asks.`, { kind: 'unknown', charged: 'maybe', service: svc, charge: chargeId });
    }
    return {
      text: `Started making the video (${offer.durationSec} seconds, about ${offer.est.known ? formatUsd(offer.est.usd) : 'an unknown price'}); media id ${mediaId}. It is made in the background and appears in the chat by itself in a few minutes. Do not wait for it or start another.`,
      mediaId, outcome: { kind: 'video', charged: 'yes', id: mediaId, service: svc },
    };
  }
  // ---- sound ----
  private async runSound(req: MediaRunRequest, held: HeldCharge, chatKey: string, skipCard: boolean): Promise<MediaRunResult> {
    const { signal } = req;
    if (!this.d.sound) return err('make_sound is not available yet.');
    const args = parseSoundArgs(req.args);
    if ('error' in args) return err(args.error);
    const prefs = await this.d.prefs.get();
    const offers = await this.soundOffers(args, req.chatRowId);
    if (offers.length === 0) return this.noProvider(req, { prompt: args.text }, 'sound');
    let offer: Offer | undefined;
    // A voice name belongs to one service, so it picks the maker.
    const byVoice = args.voice && !args.maker ? offers.find((o) => voiceOf(o.maker as SoundMaker, args.voice!)) : undefined;
    if (args.maker) {
      offer = offers.find((o) => o.maker.id === args.maker);
      if (!offer) return err(`Maker "${args.maker}" is not available here. Pick from: ${offers.map((o) => o.maker.id).join(', ')}.`);
    } else offer = byVoice ?? offers.find((o) => o.maker.id === prefs.lastMaker.sound) ?? offers.find((o) => o.maker.id === DEFAULT_SOUND_MAKER_ID) ?? offers[0];
    if (args.voice && !voiceOf(offer.maker as SoundMaker, args.voice)) {
      const m = offer.maker as SoundMaker;
      return err(`voice "${args.voice}" is not one of ${m.label}'s voices: ${m.voices.join(', ')}. Leave voice out to use ${m.defaultVoice}.`);
    }
    const wantedVoice = args.voice;
    const voiceFor = (m: SoundMaker) => (wantedVoice ? voiceOf(m, wantedVoice) : undefined) ?? m.defaultVoice;
    for (const o of offers) o.voice = voiceFor(o.maker as SoundMaker);

    const reserved = await this.approveAndReserve(req, chatKey, held, skipCard, offers, offer, args.text, 'sound', `voice ${offer.voice}`);
    if ('result' in reserved) return reserved.result;
    offer = reserved.offer; const chargeId = reserved.chargeId;
    await this.d.prefs.update({ lastMaker: { sound: offer.maker.id } }).catch(() => {}); // benign: remembering the last-used maker is a nicety

    const key = await this.d.registry.keyForRow(offer.row.id);
    if (!key) { await this.safeRelease(chatKey, chargeId); return err(`Not done: no saved key was found for the ${offer.row.label} account. Nothing was charged.`); }
    if (signal?.aborted) { await this.safeRelease(chatKey, chargeId); return err('Canceled: the user stopped this before anything was sent. Nothing was charged.', { kind: 'stopped', charged: 'none' }); }
    // Before the request leaves.
    await this.d.ledger.markSent(chatKey, chargeId);
    held.chargeId = null;
    let sound: SoundResult;
    try {
      // The ONE paid request, never retried (providers/sound.ts).
      sound = await this.d.sound(offer.maker.service as 'openai' | 'google' | 'openrouter', { key, model: offer.maker.model, text: args.text, voice: offer.voice!, now: (this.d.now ?? (() => new Date()))(), signal, fetch: this.d.fetch });
    } catch (e) { return this.failed(chatKey, chargeId, offer, e); }

    // Without a stated price the estimate (and its "about") applies.
    const cost = sound.costUsd ?? offer.est.usd;
    const costKnown = sound.costUsd !== undefined || offer.est.known;
    const approximate = sound.costUsd !== undefined ? sound.approximate : offer.est.approximate;
    let saved: Awaited<ReturnType<MediaRunner['saveSound']>>;
    try { saved = await this.saveSound(req, chatKey, offer, args.text, sound, cost, costKnown, approximate); }
    catch (e) {
      await this.safeSettle(chatKey, chargeId, cost);
      return err(`The sound was made and charged (${costKnown ? formatUsd(cost) : 'price unknown'}) but could not be saved: ${(e as Error)?.message ?? String(e)}`, { kind: 'other', charged: 'yes', service: offer.maker.service });
    }
    await this.safeSettle(chatKey, chargeId, cost);
    // The maker picked on the card may lack the requested voice.
    const voiceNote = wantedVoice && !voiceOf(offer.maker as SoundMaker, wantedVoice) ? ` Voice ${wantedVoice} isn’t available on ${offer.maker.label}; used ${offer.voice}.` : '';
    const tail = (saved.labelled ? '' : ` No AI label could be written into the file (${saved.labelReason}).`) + voiceNote;
    const price = costKnown ? `${approximate ? 'about ' : ''}${formatUsd(cost)}` : 'price unknown';
    return { text: `Saved ${saved.name}; voice ${offer.voice}; cost ${price}; media id ${saved.mediaId}.${tail}\nFolder: ${saved.dir}`, mediaId: saved.mediaId, outcome: { kind: 'sound', charged: 'yes', id: saved.mediaId, service: offer.maker.service } };
  }
  private async soundOffers(args: ParsedSoundArgs, chatRowId?: string | null): Promise<Offer[]> {
    const out: Offer[] = [];
    for (const maker of listSoundMakers()) {
      const rows = this.d.registry.rowsOfType(SERVICE_TYPE[maker.service]);
      const row = choosePayingRow(chatRowId, rows);
      if (!row || !(await this.d.registry.keyForRow(row.id))) continue;
      const enabled = rows.filter((r) => r.enabled).length;
      out.push({ maker, row, est: estimateSound(maker, args.text, (this.d.now ?? (() => new Date()))()), ...(enabled > 1 ? { accountLabel: row.label } : {}) });
    }
    return out;
  }
  private async videoOffers(args: ParsedVideoArgs, chatRowId?: string | null): Promise<Offer[]> {
    const out: Offer[] = [];
    for (const maker of listVideoMakers()) {
      const rows = this.d.registry.rowsOfType(SERVICE_TYPE[maker.service]);
      const row = choosePayingRow(chatRowId, rows);
      if (!row || !(await this.d.registry.keyForRow(row.id))) continue;
      const enabled = rows.filter((r) => r.enabled).length;
      const durationSec = clampDuration(maker as VideoMaker, args.durationSec);
      out.push({ maker, row, durationSec, est: estimateVideo(maker as VideoMaker, durationSec), ...(enabled > 1 ? { accountLabel: row.label } : {}) });
    }
    return out;
  }

  // ---- account and maker lookup ----
  private async offers(args: ParsedArgs, orModels: OrModel[] | null, chatRowId?: string | null): Promise<Offer[]> {
    const out: Offer[] = [];
    for (const maker of listMakers(orModels)) {
      const rows = this.d.registry.rowsOfType(SERVICE_TYPE[maker.service]);
      const row = choosePayingRow(chatRowId, rows);
      if (!row) continue;
      // No usable key = no account.
      if (!(await this.d.registry.keyForRow(row.id))) continue;
      const enabled = rows.filter((r) => r.enabled).length;
      out.push({ maker, row, est: estimate(maker, args.aspect, orModels, !!args.editImage), ...(enabled > 1 ? { accountLabel: row.label } : {}) });
    }
    return out;
  }
  private noProvider(req: MediaRunRequest, args: { prompt: string }, media: 'picture' | 'sound' | 'video' = 'picture'): MediaRunResult {
    const chatType = req.chatRowId ? this.chatRowType(req.chatRowId) : undefined;
    // WHY pictures only: the ChatGPT plan's image-generation note says nothing true about video.
    const chatgpt = chatType === 'chatgpt' && media === 'picture';
    this.d.asks.notice(req.sessionId, { kind: chatgpt ? 'chatgpt-only' : 'no-provider', media, prompt: args.prompt.slice(0, 300) });
    if (media === 'sound') return notDone('Not done: no paid sound provider is connected (a Google, OpenAI or OpenRouter key is needed). Tell the user they need to connect one in Cloud providers, and offer free ways to get the sound.');
    if (media === 'video') return notDone('Not done: no paid video provider is connected (an OpenRouter or Google key is needed). Tell the user they need to connect one in Cloud providers, and offer free ways to get the video.');
    return notDone(chatgpt
      ? 'Not done: this chat runs on a ChatGPT plan, which only includes image generation on chatgpt.com, and no paid image provider is connected. Tell the user, and offer free ways to get the picture.'
      : 'Not done: no paid image provider is connected. Tell the user they need to connect one in Cloud providers, and offer free ways to get the picture.');
  }
  private chatRowType(rowId: string): ProviderConfig['type'] | undefined {
    for (const t of ['chatgpt', 'openrouter', 'openai', 'google', 'anthropic', 'openai-compatible', 'local-engine'] as const) {
      if (this.d.registry.rowsOfType(t).some((r) => r.id === rowId)) return t;
    }
    return undefined;
  }

  // Public: cloud read aloud shares the limit card and failure-to-charge rules.
  async reserveOrAskLimit(req: MediaRunRequest, chatKey: string, offer: Offer, prompt: string, media: 'picture' | 'sound' | 'video' = 'picture'): Promise<{ chargeId: string } | { result: MediaRunResult }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.d.ledger.reserve(chatKey, offer.est.usd, offer.row.id);
      if (r.ok) return { chargeId: r.chargeId };
      if (attempt === 1) break;
      const options = this.d.ledger.limitOptions(chatKey);
      const outcome = await this.d.asks.ask(req.sessionId, {
        fact: { kind: 'limit', media, prompt: prompt.slice(0, 300), limit: { spentUsd: r.spentUsd, limitUsd: r.limitUsd, options } },
        limitOptions: options, signal: req.signal,
      });
      if (outcome.kind === 'answered' && outcome.choice === 'approve' && outcome.newLimit !== undefined) {
        // setLimit accepts only a value from the list main stored.
        await this.d.ledger.setLimit(chatKey, outcome.newLimit, options);
        continue;
      }
      return { result: this.limitStop(outcome) };
    }
    return { result: notDone('Not done: this chat has reached its spending limit for image, video and audio generation. Do not try again unless the user raises it.') };
  }
  private limitStop(o: AskOutcome): MediaRunResult {
    if (o.kind === 'timeout') return notDone('Not done: the user did not answer the spending-limit card. Ask the user in the chat.');
    if (o.kind === 'withdrawn') return o.reason === 'abort' ? err('Canceled: the user stopped this.', { kind: 'stopped', charged: 'none' }) : notDone('Not done: the request was withdrawn. Ask the user in the chat before trying again.');
    return notDone('Not done: this chat has reached its spending limit for image, video and audio generation, and the user did not raise it. Do not try again unless they say so.');
  }

  /** Null = go ahead. */
  private async afterCard(outcome: AskOutcome, chatKey: string, chargeId: string): Promise<MediaRunResult | null> {
    if (outcome.kind === 'skipped' || (outcome.kind === 'answered' && outcome.choice !== 'decline')) return null;
    await this.safeRelease(chatKey, chargeId);
    if (outcome.kind === 'timeout') return notDone('Not done: the user did not answer the approval card in time. Ask the user in the chat.');
    if (outcome.kind === 'withdrawn') return outcome.reason === 'abort' ? err('Canceled: the user stopped this. Nothing was charged.', { kind: 'stopped', charged: 'none' }) : notDone('Not done: the approval card was withdrawn. Nothing was charged. Ask the user in the chat before trying again.');
    return notDone('The user declined. Nothing was made or charged. Do not try again unless they ask; tell them in the chat and offer another way.' + (outcome.note ? ` They wrote: ${outcome.note}` : ''), { kind: 'declined', charged: 'none' });
  }

  // ---- failures: what happens to the charge (design §6) ----
  async failed(chatKey: string, chargeId: string, offer: Offer, e: unknown): Promise<MediaRunResult> {
    const service = SERVICE_WORDS[offer.maker.service];
    const svc = offer.maker.service;
    // With the charge id, Clear can remove exactly this charge.
    const maybe = (kind: MediaOutcomeLine['kind']): MediaOutcomeLine => ({ kind, charged: 'maybe', service: svc, charge: chargeId });
    if (e instanceof MediaAbortError && e.timedOut) {
      // Nobody stopped it: a timeout, possibly billed.
      await this.safeUnconfirmed(chatKey, chargeId);
      return err(`The ${service} service did not answer within 5 minutes, so the request was given up on. It may have been charged — check your ${service} account. Do not retry unless the user asks.`, maybe('unknown'));
    }
    if (e instanceof MediaAbortError) {
      if (!e.sent) { await this.safeRelease(chatKey, chargeId); return err('Canceled: the user stopped this before anything was sent. Nothing was charged.', { kind: 'stopped', charged: 'none' }); }
      await this.safeUnconfirmed(chatKey, chargeId);
      return err(`Canceled after the request was sent. It may have been charged — check your ${service} account.`, maybe('stopped'));
    }
    if (e instanceof MediaProviderError) {
      const said = e.serviceDetail ? ` (${e.serviceDetail})` : '';
      switch (e.kind) {
        case 'refused': await this.safeRelease(chatKey, chargeId); return err(`The service refused the request, nothing charged. You may suggest different wording; never retry by yourself.${said}`, { kind: 'refused', charged: 'none' });
        case 'out-of-credit': await this.safeRelease(chatKey, chargeId); return err(`${e.message} Nothing was charged. Billing page: ${e.billingUrl ?? 'the service\'s billing page'}.${said}`, { kind: 'out-of-credit', charged: 'none', billing: svc });
        case 'not-set-up': await this.safeRelease(chatKey, chargeId); {
          const badKey = e instanceof MediaKeyError; // the key, not the account: no verification page fixes it
          return err(`${badKey ? '' : `This account isn't set up for ${offer.maker.label} yet. `}${e.message} Nothing was charged.${said}`, { kind: 'not-set-up', charged: 'none', ...(!badKey && svc === 'openai' ? { verify: 'openai' as const } : {}) });
        }
        case 'busy': await this.safeRelease(chatKey, chargeId); return err(`${e.message} Nothing was charged. Try again shortly, only if the user asks.${said}`, { kind: 'busy', charged: 'none' });
        default: {
          // 4xx = rejected, so not billed. Anything else may have been.
          const m = /^HTTP (\d{3})/.exec(e.serviceDetail);
          const status = m ? Number(m[1]) : 0;
          if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
            await this.safeRelease(chatKey, chargeId);
            return err(`${e.message} Nothing was charged.${said}`, { kind: 'unknown', charged: 'none' });
          }
          await this.safeUnconfirmed(chatKey, chargeId);
          return err(`${e.message} It may have been charged — check your ${service} account. Do not retry unless the user asks.${said}`, maybe('unknown'));
        }
      }
    }
    await this.safeUnconfirmed(chatKey, chargeId);
    return err(`The request failed: ${(e as Error)?.message ?? String(e)}. It may have been charged — check your ${service} account.`, maybe('unknown'));
  }

  /** Into the project's Generated Media folder, never overwriting. */
  private async writeUnique(req: MediaRunRequest, stemWords: string, ext: string, bytes: Uint8Array): Promise<{ name: string; dir: string; file: string; now: Date }> {
    const now = (this.d.now ?? (() => new Date()))();
    const home = path.resolve(this.d.homeDir);
    // A chat in the home folder must not fill it.
    const dir = path.resolve(req.cwd) === home ? path.join(home, 'Pictures', 'YouCoded') : path.join(path.resolve(req.cwd), 'Generated Media');
    await fs.mkdir(dir, { recursive: true });
    const stem = `${localDay(now)} ${stemWords}`;
    let name = '', file = '';
    for (let n = 1; n < 1000; n++) {
      name = `${stem}${n === 1 ? '' : ` (${n})`}.${ext}`;
      file = path.join(dir, name);
      try { await fs.writeFile(file, bytes, { flag: 'wx' }); break; } // wx: never overwrite
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n === 999) throw e; }
    }
    return { name, dir, file, now };
  }
  private async save(req: MediaRunRequest, chatKey: string, offer: Offer, prompt: string, p: PictureResult, cost: number, costKnown: boolean) {
    const ext = p.mime === 'image/jpeg' ? 'jpg' : p.mime === 'image/webp' ? 'webp' : 'png';
    const { name, dir, file, now } = await this.writeUnique(req, shortWords(prompt), ext, p.bytes);
    const madeAt = now.toISOString();
    const label = await this.d.writeLabel(file, ext === 'jpg' ? 'jpeg' : (ext as 'png' | 'webp'), { maker: offer.maker.label, madeAt });
    const real = await fs.realpath(file);
    const mediaId = 'm_' + randomUUID().replace(/-/g, '').slice(0, 16);
    await this.d.ledger.recordFile(mediaId, {
      path: real, kind: 'picture', chatKey, name, maker: offer.maker.label, ...(costKnown ? { costUsd: cost } : {}),
      costComputed: p.costComputed, madeAt, width: p.width, height: p.height, mime: p.mime,
    });
    return { name, dir, mediaId, labelled: label.labelled, labelReason: label.labelled ? '' : label.reason };
  }
  private async saveSound(req: MediaRunRequest, chatKey: string, offer: Offer, text: string, s: SoundResult, cost: number, costKnown: boolean, approximate: boolean) {
    const mp3 = s.mime === 'audio/mpeg';
    const ext = mp3 ? 'mp3' : 'wav';
    const { name, dir, file, now } = await this.writeUnique(req, shortWords(text, 'sound'), ext, s.bytes);
    const madeAt = now.toISOString();
    const label = await this.d.writeLabel(file, ext, { maker: offer.maker.label, madeAt });
    const real = await fs.realpath(file);
    const mediaId = 'm_' + randomUUID().replace(/-/g, '').slice(0, 16);
    await this.d.ledger.recordFile(mediaId, {
      path: real, kind: 'sound', chatKey, name, maker: offer.maker.label, ...(costKnown ? { costUsd: cost } : {}),
      costComputed: s.costComputed, ...(costKnown && approximate ? { costApproximate: true } : {}), madeAt, mime: mp3 ? 'audio/mpeg' : 'audio/wav',
      ...(s.durationSec !== undefined ? { durationSec: s.durationSec } : {}),
    });
    return { name, dir, mediaId, labelled: label.labelled, labelReason: label.labelled ? '' : label.reason };
  }

  // Ledger calls can throw; log so the result is still said.
  private async safeRelease(chatKey: string, id: string) { try { await this.d.ledger.release(chatKey, id); } catch (e) { this.log('WARN', 'media: could not release a charge', { chatKey, id, error: String(e) }); } }
  private async safeUnconfirmed(chatKey: string, id: string) { try { await this.d.ledger.markUnconfirmed(chatKey, id); } catch (e) { this.log('WARN', 'media: could not mark a charge unconfirmed', { chatKey, id, error: String(e) }); } }
  private async safeSettle(chatKey: string, id: string, cost: number) { try { await this.d.ledger.settle(chatKey, id, cost); } catch (e) { this.log('WARN', 'media: could not settle a charge', { chatKey, id, error: String(e) }); } }
}

function toAskMaker(o: Offer): MediaAskMaker {
  // The card reads "Nano Banana 2.1 · Google · about $0.03": the service is who is paid.
  const service = SERVICE_WORDS[o.maker.service];
  return { id: o.maker.id, label: shortMakerName(o.maker.label), service, priceUsd: o.est.usd, priceKnown: o.est.known, approximate: o.est.approximate, ...(o.accountLabel ? { accountLabel: o.accountLabel } : {}) };
}

/** Appends the machine line (shared/media-outcome.ts). A result with no `outcome` is returned as it is. */
function withLine(r: MediaRunResult): MediaRunResult {
  return r.outcome ? { ...r, text: `${r.text}\n${formatMediaLine(r.outcome)}` } : r;
}

/** `<yyyy-mm-dd> <short words>`: the first few plain words of the request. */
function shortWords(prompt: string, fallback = 'picture'): string {
  const words = prompt.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).slice(0, 5).join(' ').slice(0, 40).trim();
  return words || fallback;
}

interface ParsedArgs { prompt: string; maker?: string; aspect: PictureAspect; editImage?: string }
function parseArgs(a: Record<string, unknown>): ParsedArgs | { error: string } {
  const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
  if (!prompt) return { error: 'prompt is required: say what the picture should show.' };
  if (prompt.length > 8000) return { error: 'prompt is too long (8000 characters at most).' };
  const aspect = (a.aspect ?? '1:1') as PictureAspect;
  if (!ASPECTS.includes(aspect)) return { error: `aspect must be one of ${ASPECTS.join(', ')}.` };
  if (a.maker !== undefined && typeof a.maker !== 'string') return { error: 'maker must be one of: ' + makerIds().join(', ') + '.' };
  if (typeof a.maker === 'string' && !getMaker(a.maker)) return { error: `Maker "${a.maker}" is not available here. Pick from: ${makerIds().join(', ')}.` };
  if (a.edit_image !== undefined && (typeof a.edit_image !== 'string' || !a.edit_image)) return { error: 'edit_image must be a file path.' };
  return { prompt, aspect, ...(typeof a.maker === 'string' ? { maker: a.maker } : {}), ...(typeof a.edit_image === 'string' ? { editImage: a.edit_image } : {}) };
}

interface ParsedSoundArgs { text: string; maker?: string; voice?: string }
const MAX_SPEECH_CHARS = 4000;
function parseSoundArgs(a: Record<string, unknown>): ParsedSoundArgs | { error: string } {
  const text = typeof a.text === 'string' ? a.text.trim() : '';
  if (!text) return { error: 'text is required: say what the voice should speak.' };
  if (text.length > MAX_SPEECH_CHARS) return { error: `text is too long (${MAX_SPEECH_CHARS} characters at most). Split it and ask the user before making a second sound.` };
  if (a.maker !== undefined && (typeof a.maker !== 'string' || !getSoundMaker(a.maker))) return { error: `Maker "${String(a.maker)}" is not available here. Pick from: ${soundMakerIds().join(', ')}.` };
  if (a.voice !== undefined && (typeof a.voice !== 'string' || !a.voice.trim())) return { error: 'voice must be a voice name.' };
  return { text, ...(typeof a.maker === 'string' ? { maker: a.maker } : {}), ...(typeof a.voice === 'string' ? { voice: a.voice.trim() } : {}) };
}
/** The maker's own spelling of a voice name (matched ignoring case), or undefined when it has no such voice. */
function voiceOf(m: SoundMaker, want: string): string | undefined { return m.voices.find((v) => v.toLowerCase() === want.toLowerCase()); }

interface ParsedVideoArgs { prompt: string; maker?: string; aspect: '16:9' | '9:16'; durationSec?: number }
function parseVideoArgs(a: Record<string, unknown>): ParsedVideoArgs | { error: string } {
  const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
  if (!prompt) return { error: 'prompt is required: say what the video should show.' };
  if (prompt.length > 8000) return { error: 'prompt is too long (8000 characters at most).' };
  const aspect = (a.aspect ?? '16:9') as string;
  if (aspect !== '16:9' && aspect !== '9:16') return { error: 'aspect must be 16:9 or 9:16.' };
  if (a.maker !== undefined && (typeof a.maker !== 'string' || !getVideoMaker(a.maker))) return { error: `Maker "${String(a.maker)}" is not available here. Pick from: ${videoMakerIds().join(', ')}.` };
  if (a.duration_sec !== undefined && (typeof a.duration_sec !== 'number' || !Number.isFinite(a.duration_sec) || a.duration_sec <= 0 || a.duration_sec > 120)) return { error: 'duration_sec must be a number of seconds, up to 120.' };
  return { prompt, aspect, ...(typeof a.maker === 'string' ? { maker: a.maker } : {}), ...(typeof a.duration_sec === 'number' ? { durationSec: a.duration_sec } : {}) };
}

async function readEditImage(p: string, cwd: string): Promise<{ bytes: Uint8Array; mime: string; path: string; external: boolean } | { error: string }> {
  // Local import: the guard module pulls in the file tools' path rules; only the editing path needs it.
  const { checkPathGuard, resolveP } = await import('../harness/tools/guards');
  const verdict = checkPathGuard(p, cwd);
  if (verdict.kind === 'deny') return { error: `edit_image: ${verdict.reason}` };
  // 'external' makes the money card unskippable.
  const external = verdict.kind === 'external';
  const abs = resolveP(p, cwd);
  let buf: Buffer;
  try {
    const st = await fs.stat(abs);
    if (!st.isFile()) return { error: `edit_image: ${abs} is not a file.` };
    if (st.size > MAX_EDIT_BYTES) return { error: `edit_image: ${abs} is larger than 20 MB.` };
    buf = await fs.readFile(abs);
  } catch (e) { return { error: `edit_image: ${abs} could not be read (${(e as NodeJS.ErrnoException).code ?? 'unknown'}).` }; }
  const info = readImageInfo(buf);
  if (!info) return { error: `edit_image: ${abs} is not a PNG, JPEG or WebP picture.` };
  return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mime: info.mime, path: abs, external };
}
