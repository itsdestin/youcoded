// The read-aloud voice, pinned (card 267, read-aloud tiers, design §9): the YouCoded basic voice (KittenTTS). Same discipline as voice-pin.ts: a digest and the exact paths that
// must exist, so a changed upstream fails loudly instead of installing a folder that cannot speak.
// (Kokoro, the bigger ~104 MB voice, was dropped 2026-12-21 on the owner's word; kokoro-cleanup.ts deletes what it left on computers.)
import * as path from 'path';
import { voiceRoot } from './voice-pin';
import type { VoiceFileSet } from './voice-assets';
import { convertKittenPack } from './kitten-pack';
import { BASIC_VOICES_BY_LANG, type BasicLang } from '../../shared/tts-types';

// Files every sherpa-onnx voice archive carries (the speakers, the tokens and the espeak-ng speech data folder).
export const TTS_VOICES_FILE = 'voices.bin';
export const TTS_TOKENS_FILE = 'tokens.txt';
export const TTS_DATA_DIR = 'espeak-ng-data';

/** How many pieces of sound the voice may make beyond the last one the page finished playing (the worker's bound; the service mirrors it to know when the voice is waiting on the page). */
export const TTS_AHEAD = 3;

// ─── The YouCoded basic voice (KittenTTS nano v0.8, fp32), 2026-12-21 ─────────────────────────────────────────────────────────────────────────
// A small, quick, no-big-AI voice for slow or busy computers. It replaced eSpeak NG (owner decision 2026-12-21: the robotic eSpeak voices were hard to understand).
//  - What it is: KittenML's KittenTTS nano v0.8 (8 English speakers), converted for sherpa-onnx and published by k2-fsa as `kitten-nano-en-v0_8-fp32.tar.bz2`
//    on k2-fsa's tts-models release page. It runs on the sherpa-onnx runtime voice typing also uses, in its own read-aloud process (tts-worker.ts), so there is no
//    second engine and no GPL code of ours: the runtime is fetched with voice typing's download if the computer does not have it yet.
//  - Licence: Apache-2.0. The archive's own LICENSE is the Apache text (kept beside the files: it is in KITTEN_REQUIRED, so it is unpacked into the voice folder);
//    the upstream model KittenML/kitten-tts-nano-0.8 is Apache-2.0. (That LICENSE is the unfilled Apache template; the real source is the upstream model card.)
//  - espeak-ng-data (checked 2026-12-21): this archive also carries the espeak-ng speech data folder (the data half of espeak-ng, GPL-3.0-or-later; the model uses it
//    only to turn words into sounds). The data half of espeak-ng is GPL-3.0-or-later and the archive carries no licence text for it: plain data read by the Apache-2.0 runtime, never bundled or
//    re-hosted by YouCoded; the computer fetches it straight from k2-fsa's release, so k2-fsa is the distributor. No credit line beyond the one for the model itself
//    (the About screen's KittenTTS entry).
//  - Digest: the archive downloaded fresh from the URL below and `sha256sum`-ed, 2026-12-21: 63,815,222 bytes; unpacks to about 78 MB (model.fp32.onnx, voices.bin,
//    tokens.txt, espeak-ng-data/, LICENSE, README.md).
//  - The eight speakers, by sherpa-onnx speaker id (also BASIC_VOICES in shared/tts-types.ts): 0 Jasper, 1 Bella, 2 Bruno, 3 Luna, 4 Hugo, 5 Rosie, 6 Leo, 7 Kiki.
const BASIC_ID = 'kitten-nano-en-v0_8-fp32';
const BASIC_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kitten-nano-en-v0_8-fp32.tar.bz2';
const BASIC_SHA256 = '16092117bfe591ddcd58d078e1454603b8e1caea46f85653b2c2efae76bd883e';
const BASIC_VOICE_BYTES = 63815222;
const BASIC_UNPACKED_BYTES = 78_100_000;
export const BASIC_VOICE_MB = Math.ceil(BASIC_VOICE_BYTES / 1e6);
export const BASIC_MODEL_FILE = 'model.fp32.onnx';
const BASIC_REQUIRED = [BASIC_MODEL_FILE, TTS_VOICES_FILE, TTS_TOKENS_FILE, 'LICENSE', `${TTS_DATA_DIR}/phontab`, `${TTS_DATA_DIR}/en_dict`, `${TTS_DATA_DIR}/lang/gmw/en-US`];

/** `<userData>/voice/basic-voice`: holds the one folder of the archive. (The eSpeak-era install used this folder too; the install replaces it whole.) */
const basicRoot = (userData: string): string => path.join(voiceRoot(userData), 'basic-voice');
/** The folder sherpa is told about: model, voices.bin, tokens.txt and espeak-ng-data. */
export const basicModelDir = (userData: string): string => path.join(basicRoot(userData), BASIC_ID);

export function basicFileSet(userData: string): VoiceFileSet {
  return {
    id: `${BASIC_ID}@${BASIC_SHA256.slice(0, 12)}`, label: 'the YouCoded basic voice', rootDir: basicRoot(userData), innerDir: BASIC_ID, files: [],
    archive: { url: BASIC_URL, digest: { algo: 'sha256' as const, encoding: 'hex' as const, digest: BASIC_SHA256 }, bytes: BASIC_VOICE_BYTES, unpackedBytes: BASIC_UNPACKED_BYTES, requiredRelPaths: BASIC_REQUIRED },
  };
}

// ─── The basic voice in other languages (KittenTTS 2 nano, int8), 2026-12-22 ───────────────────────────────────────────────────────────────────
//  - What it is: KittenML's KittenTTS 2 nano, Apache-2.0 (its model card), one 17 MB model per language. Fetched from KittenML's own page at the commit below, never re-hosted.
//  - It is published for KittenML's Python package, not for sherpa-onnx, so each pack is converted on this computer after its digests pass (kitten-pack.ts).
//  - Pronunciation data (espeak-ng-data, see the licence note above): the English voice already carries it; a computer without that voice fetches the same data alone (7 MB, k2-fsa's
//    release, checked identical to the English archive's folder 2026-12-22), so nobody needs the 64 MB English voice to hear Spanish.
//  - Measured 2026-12-22 on this busy machine: 3-17x faster than talking. The bigger "mini" was too slow here; Supertonic garbled at 1.75x and its licence restricts use.
const PACK_REV = '0843ae614780b04e4260c91b601e374c4b81250d';
const PACK_URL = `https://huggingface.co/KittenML/kitten-tts-2-nano/resolve/${PACK_REV}`;
const PACK_MODEL_BYTES = 17364795;
const PACK_VOCAB_SHA256 = 'f96ba7baac25095152c28d9d23bca33685cd7411aad802f9fb1c9a3d2b06d046';
const PACK_VOCAB_BYTES = 1313;
type PackLang = Exclude<BasicLang, 'en'>;
const PACKS: Record<PackLang, { /** espeak-ng's name for the accent the model was made with */ espeak: string; model: string; voices: string; voicesBytes: number }> = {
  es: { espeak: 'es-419', model: '7efddfea453df71990aa8f89ba2cebb9d2e5cdba87175055cbb6af5e1079e9fa', voices: 'e88542f65387a9b00700ba0b65361ac6329cfc35a97386a6cd232267f8e50052', voicesBytes: 2089950 },
  fr: { espeak: 'fr', model: '8fa2289b36fc15108801997a76df3c36c57cfc922c6b0276aa97e75299f904c6', voices: '0ea74dde2948acc3a5e7ebb664a2cbc0e7c6d021ffdaf3edbbb1707a35355c22', voicesBytes: 1567482 },
  de: { espeak: 'de', model: 'ca09996f77955c3c50ac7713f4660fb1c4aa7c691a2db97ad4161942fd1127f6', voices: '6e2d792497a0097ce8deec3ec1ead649653dcaf7c1819faadc2789e89ac31827', voicesBytes: 2089942 },
  it: { espeak: 'it', model: 'eb62fe46239893884f0125eb5be738f11727136f861df5881013dbd2a3ff883b', voices: '314a0321a0764c0af60b59b71db4b2df276eb0013a797e51a03fabec6fcb9355', voicesBytes: 2089974 },
  pt: { espeak: 'pt-br', model: 'e7797db01877d02941b755801161b209884f76648386fffdefb4fd889b550152', voices: '080d85a7f4d3b3ab5deb83bd7f4ba3278ef040a0be86b743ca80ad4a9e277807', voicesBytes: 2089960 },
  ru: { espeak: 'ru', model: 'b65aebabab795be6b1ee59ac351136ae880075807760b3eebc15ce6ce99c48cf', voices: '833bb1d28a719c0ce4fd969bf1377ea03099fa1e6714949e0df5b0fd5c1bebe7', voicesBytes: 2089956 },
  hi: { espeak: 'hi', model: '6345d5d67974741e7e6c60f3e90bb0df0785ee759c439150755f32b5c7e138b3', voices: '10a0e6474419bfda843adede81ca3cb22cfd428319a40979ecb26761fb2cce3d', voicesBytes: 2089954 },
};
export const PACK_MODEL_FILE = 'model.onnx';
const hex = (digest: string) => ({ algo: 'sha256' as const, encoding: 'hex' as const, digest });
const packRoot = (userData: string, lang: PackLang): string => path.join(voiceRoot(userData), `basic-voice-${lang}`);

const SPEECH_DATA_SHA256 = '4135ccf82e1f40613491c0874d4945ae9e9c7840933d8e25a6f9e003d9ebf533';
const SPEECH_DATA_BYTES = 7252012;
const speechDataRoot = (userData: string): string => path.join(voiceRoot(userData), 'speech-data');
/** Where a pack may find the pronunciation data, best first. */
export const speechDataDirs = (userData: string): string[] => [path.join(basicModelDir(userData), TTS_DATA_DIR), path.join(speechDataRoot(userData), TTS_DATA_DIR)];
export function speechDataFileSet(userData: string): VoiceFileSet {
  return {
    id: `espeak-ng-data@${SPEECH_DATA_SHA256.slice(0, 12)}`, label: 'the pronunciation data', rootDir: speechDataRoot(userData), innerDir: TTS_DATA_DIR, files: [],
    archive: { url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/espeak-ng-data.tar.bz2', digest: hex(SPEECH_DATA_SHA256), bytes: SPEECH_DATA_BYTES, unpackedBytes: 18_000_000, requiredRelPaths: ['phontab', 'phonindex', 'phondata', 'intonations'] },
  };
}

/** The folder one language's converted voice sits in (the English voice keeps its own). */
export const modelDirFor = (userData: string, lang: BasicLang): string => (lang === 'en' ? basicModelDir(userData) : path.join(packRoot(userData, lang), lang));
export function packFileSet(userData: string, lang: PackLang): VoiceFileSet {
  const p = PACKS[lang];
  return {
    // `c1` is the conversion's own version: change it when kitten-pack.ts writes something different, and every computer rebuilds its packs.
    id: `kitten-2-nano-${lang}@${p.model.slice(0, 12)}-c1`, label: 'the voice', rootDir: packRoot(userData, lang), innerDir: lang,
    files: [
      { rel: PACK_MODEL_FILE, url: `${PACK_URL}/kitten_tts_2_nano_${lang}.onnx`, digest: hex(p.model), bytes: PACK_MODEL_BYTES },
      { rel: 'voices.npz', url: `${PACK_URL}/voices_${lang}.npz`, digest: hex(p.voices), bytes: p.voicesBytes },
      { rel: 'vocab.json', url: `${PACK_URL}/vocab.json`, digest: hex(PACK_VOCAB_SHA256), bytes: PACK_VOCAB_BYTES },
    ],
    finish: { run: (dir) => convertKittenPack(dir, { model: PACK_MODEL_FILE, espeak: p.espeak, speakers: BASIC_VOICES_BY_LANG[lang].map((v) => v.id.split('/')[1]) }), makes: [TTS_VOICES_FILE, TTS_TOKENS_FILE] },
  };
}
/** What a person is told a language's download weighs, in MB. */
export function packMb(lang: PackLang, withSpeechData: boolean): number { return Math.ceil((PACK_MODEL_BYTES + PACKS[lang].voicesBytes + PACK_VOCAB_BYTES + (withSpeechData ? SPEECH_DATA_BYTES : 0)) / 1e6); }
