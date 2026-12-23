// Read aloud. The basic voice pushes tts:chunk to the ONE window that asked (computer only); a cloud voice
// returns audio in the answer, since phones and remote browsers receive no pushed audio. A device's own voice
// never comes here.
import { IPC } from '../../shared/backend-contract';
import { BASIC_LANGS, parseBasicLang } from '../../shared/tts-types';
import type { TtsSpeakRequest, TtsSpeakResult, TtsStatus } from '../../shared/tts-types';
import { getMediaSupport } from '../media/service';
import { listSoundMakers, voiceTakesSpeed } from '../media/catalog';
import { getTtsService, basicDefaultsToThisComputer } from '../voice/tts-handlers';
import { defineChannel, type MainChannelDef, type MainChannelCtx } from './channel-def';

const support = () => { const s = getMediaSupport(); if (!s) throw new Error('read aloud is not ready'); return s; };
const windowOf = (ctx: MainChannelCtx): number => ctx.windowId ?? ctx.sender?.id ?? -1;
const SERVICE_WORDS: Record<string, string> = { google: 'Google', openai: 'OpenAI', openrouter: 'OpenRouter' };
/** Every sentence of a cloud read is paid text. */
const MAX_SENTENCES = 4000;
const MAX_CHARS = 120_000;

function validate(p: TtsSpeakRequest): string | null {
  if (!p || typeof p.readId !== 'string' || !/^[\w-]{1,64}$/.test(p.readId)) return 'That reading has no id.';
  if (!Array.isArray(p.sentences) || p.sentences.length === 0) return 'There is nothing to read.';
  if (p.sessionId !== undefined && typeof p.sessionId !== 'string') return 'That chat is not known.';
  for (const s of p.sentences) if (typeof s !== 'string') return 'There is nothing to read.';
  if (!Number.isInteger(p.from) || p.from < 0 || p.from >= p.sentences.length) return 'That place in the message does not exist.';
  return null;
}
/** Caps apply to cloud only: the basic voice is free and its queue is bounded by ack. */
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
  if (desktop) getTtsService().watch(windowOf(ctx));
  return {
    settings,
    basic: desktop ? getTtsService().voiceState() : null,
    basicLangs: desktop ? Object.fromEntries(BASIC_LANGS.map((l) => [l, getTtsService().voiceState(l)])) : null,
    // Only the computer knows its system; a connected phone browser must still use the phone's own voice.
    defaultTier: desktop && basicDefaultsToThisComputer() ? 'basic' : 'device',
    cloud: pick
      ? { ready: true, makerLabel: pick.maker.label, service: SERVICE_WORDS[pick.maker.service] ?? pick.maker.service, voice: pick.voice }
      : { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' },
    makers: listSoundMakers().map((m) => ({ id: m.id, service: SERVICE_WORDS[m.service] ?? m.service, label: m.label, voices: [...m.voices], defaultVoice: m.defaultVoice, hasAccount: !!accounts[m.id], takesSpeed: voiceTakesSpeed(m) })),
  };
}

export const ttsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.TTS_STATUS, kind: 'handle', handler: (_p, ctx) => status(ctx) }),
  // Downloads the basic voice, or with `cancel` stops that download; no `lang` means English.
  defineChannel({ name: IPC.TTS_DOWNLOAD, kind: 'handle', desktopOnly: true, handler: async (p, ctx) => {
    const { lang: asked, cancel } = (p ?? {}) as { lang?: unknown; cancel?: boolean };
    const lang = parseBasicLang(asked) ?? 'en';
    return cancel ? getTtsService().cancelDownload(lang) : getTtsService().download(windowOf(ctx), lang);
  } }),
  defineChannel({
    name: IPC.TTS_SPEAK, kind: 'handle',
    handler: async (p, ctx): Promise<TtsSpeakResult> => {
      const bad = validate(p);
      if (bad) return { ok: false, error: bad, kind: 'failed' };
      const s = support();
      const settings = (await s.prefs.get()).readAloud;
      // Each device keeps its own voice choice, so the request names the tier. A missing tier is refused, never
      // defaulted: a paid voice only when the page SAYS cloud.
      const tier = p.sample ? 'cloud' : p.tier;
      if (tier === 'basic') {
        if (ctx.door !== 'desktop') return { ok: false, error: 'The basic voice only runs on the computer itself.', kind: 'failed' };
        return getTtsService().speak(windowOf(ctx), p);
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
        if (ctx.door === 'desktop') await getTtsService().stop(windowOf(ctx), p.readId);
        await support().readAloud.stop(p.readId);
      }
      return { ok: true as const };
    },
  }),
  // One per sentence played.
  defineChannel({ name: IPC.TTS_ACK, kind: 'on', desktopOnly: true, handler: (p, ctx) => { if (p && typeof p.readId === 'string' && typeof p.seq === 'number') getTtsService().ack(windowOf(ctx), p.readId, p.seq); } }),
];
