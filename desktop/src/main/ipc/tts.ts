// tts.ts — read aloud (card 267 task 9, design §9/§11): tts:status / download / speak / stop / ack. This device's own voice never comes here (the page
// speaks it). The sound itself is pushed on tts:chunk to the
// ONE window that asked (the built-in voice, computer only) or returned in the answer (a cloud voice, which is how a paired phone and a remote
// browser get it: they can receive no pushed audio).
//
// Phone policy (design §11, answered 2026-12-13: allow): status / speak / stop are open to a paired phone and a remote browser, where speak can only
// use the cloud voice. download and ack belong to the built-in voice on THIS computer, so they stay desktopOnly.
import { IPC } from '../../shared/backend-contract';
import type { TtsSpeakRequest, TtsSpeakResult, TtsStatus } from '../../shared/tts-types';
import { getMediaSupport } from '../media/service';
import { listSoundMakers } from '../media/catalog';
import { getTtsService, basicDefaultsToThisComputer } from '../voice/tts-handlers';
import { defineChannel, type MainChannelDef, type MainChannelCtx } from './channel-def';

const support = () => { const s = getMediaSupport(); if (!s) throw new Error('read aloud is not ready'); return s; };
const windowOf = (ctx: MainChannelCtx): number => ctx.windowId ?? ctx.sender?.id ?? -1;
const SERVICE_WORDS: Record<string, string> = { google: 'Google', openai: 'OpenAI', openrouter: 'OpenRouter' };
/** WHY bounds: a phone can send this, and every sentence of a cloud read is paid text. */
const MAX_SENTENCES = 4000;
const MAX_CHARS = 120_000;

/** The shape every reading needs, whichever voice reads it. */
function validate(p: TtsSpeakRequest): string | null {
  if (!p || typeof p.readId !== 'string' || !/^[\w-]{1,64}$/.test(p.readId)) return 'That reading has no id.';
  if (!Array.isArray(p.sentences) || p.sentences.length === 0) return 'There is nothing to read.';
  if (p.sessionId !== undefined && typeof p.sessionId !== 'string') return 'That chat is not known.';
  for (const s of p.sentences) if (typeof s !== 'string') return 'There is nothing to read.';
  if (!Number.isInteger(p.from) || p.from < 0 || p.from >= p.sentences.length) return 'That place in the message does not exist.';
  return null;
}
/** WHY caps only here (cloud): every sentence sent to a cloud voice is paid text, and a phone can send this. The built-in voice costs nothing but time, and
 *  its own queue is bounded by ack, so a long reply must not be refused there. */
function validateCloud(p: TtsSpeakRequest): string | null {
  if (p.sentences.length > MAX_SENTENCES) return 'This is too long to read aloud with a cloud voice.';
  let total = 0;
  for (const s of p.sentences) total += s.length;
  if (total > MAX_CHARS) return 'This is too long to read aloud with a cloud voice.';
  return null;
}

async function status(ctx: MainChannelCtx): Promise<TtsStatus> {
  const s = support();
  const settings = (await s.prefs.get()).readAloud;
  const desktop = ctx.door === 'desktop';
  const accounts = await s.readAloud.accounts();
  const pick = await s.readAloud.choose(settings);
  return {
    settings,
    builtin: desktop ? getTtsService().builtinState() : null,
    basic: desktop ? getTtsService('basic').builtinState() : null,
    // WHY decided here and not in the page: only the computer knows its own system, and a phone browser connected to it must still read with the phone's own voice.
    defaultTier: desktop && basicDefaultsToThisComputer() ? 'basic' : 'device',
    cloud: pick
      ? { ready: true, makerLabel: pick.maker.label, service: SERVICE_WORDS[pick.maker.service] ?? pick.maker.service, voice: pick.voice }
      : { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' },
    makers: listSoundMakers().map((m) => ({ id: m.id, service: SERVICE_WORDS[m.service] ?? m.service, label: m.label, voices: [...m.voices], defaultVoice: m.defaultVoice, hasAccount: !!accounts[m.id] })),
  };
}

export const ttsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.TTS_STATUS, kind: 'handle', handler: (_p, ctx) => status(ctx) }),
  // WHY the voice named in the request, Kokoro when none: the page's download and remove calls meant Kokoro before the basic voice existed.
  defineChannel({ name: IPC.TTS_DOWNLOAD, kind: 'handle', desktopOnly: true, handler: (p, ctx) => getTtsService(p?.engine === 'basic' ? 'basic' : 'kokoro').download(windowOf(ctx)) }),
  defineChannel({ name: IPC.TTS_REMOVE, kind: 'handle', desktopOnly: true, handler: (p) => getTtsService(p?.engine === 'basic' ? 'basic' : 'kokoro').remove() }),
  defineChannel({
    name: IPC.TTS_SPEAK, kind: 'handle',
    handler: async (p, ctx): Promise<TtsSpeakResult> => {
      const bad = validate(p);
      if (bad) return { ok: false, error: bad, kind: 'failed' };
      const s = support();
      const settings = (await s.prefs.get()).readAloud;
      // WHY the page names the tier (rebuilt 2026-12-13; before, this read a saved computer-wide mode): each device keeps its own choice (a phone browser
      // connected to this computer may pick differently from the computer), so the request carries it. WHY a missing tier is refused, never defaulted: a
      // reading is paid only when the page SAYS cloud, so no old or odd caller can turn on a paid voice by omission.
      const tier = p.sample ? 'cloud' : p.tier;
      if (tier === 'builtin' || tier === 'basic') {
        // The built-in voices' audio is pushed to ONE window of this computer; a phone or browser can receive no pushed audio (see the top of this file).
        if (ctx.door !== 'desktop') return { ok: false, error: `The ${tier === 'basic' ? 'basic' : 'built-in'} voice only runs on the computer itself.`, kind: 'failed' };
        return getTtsService(tier === 'basic' ? 'basic' : 'kokoro').speak(windowOf(ctx), p);
      }
      if (tier !== 'cloud') return { ok: false, error: 'No voice was chosen for this reading.', kind: 'failed' };
      const tooLong = validateCloud(p);
      if (tooLong) return { ok: false, error: tooLong, kind: 'failed' };
      return s.readAloud.speak(p, settings);
    },
  }),
  defineChannel({
    name: IPC.TTS_STOP, kind: 'handle',
    handler: async (p, ctx) => {
      if (p && typeof p.readId === 'string') {
        // WHY both: the page does not say which voice made this reading, and a stop for a reading the other voice never had is a no-op.
        if (ctx.door === 'desktop') { await getTtsService().stop(windowOf(ctx), p.readId); await getTtsService('basic').stop(windowOf(ctx), p.readId); }
        await support().readAloud.stop(p.readId);
      }
      return { ok: true as const };
    },
  }),
  // Fire-and-forget: one tiny message per sentence played.
  defineChannel({ name: IPC.TTS_ACK, kind: 'on', desktopOnly: true, handler: (p, ctx) => { if (p && typeof p.readId === 'string' && typeof p.seq === 'number') getTtsService().ack(windowOf(ctx), p.readId, p.seq); } }),
];
