// Pins for the read-aloud voice: digest and required paths, so a changed upstream
// fails loudly (as voice-pin.ts).
import * as path from 'path';
import { voiceRoot } from './voice-pin';
import type { VoiceFileSet } from './voice-assets';
import { convertKittenPack } from './kitten-pack';
import { BASIC_VOICES_BY_LANG, type BasicLang } from '../../shared/tts-types';

// Files every sherpa-onnx voice archive carries.
export const TTS_VOICES_FILE = 'voices.bin';
export const TTS_TOKENS_FILE = 'tokens.txt';
const TTS_DATA_DIR = 'espeak-ng-data';

/** How many sounds the voice may run ahead of playback (worker and service). */
export const TTS_AHEAD = 3;

// Basic voice: KittenTTS nano v0.8 (Apache-2.0, 8 speakers; ids match
// BASIC_VOICES in shared/tts-types.ts), converted and published by k2-fsa.
// The archive's espeak-ng-data is GPL-3.0-or-later with no licence text: fetched
// from k2-fsa's release by the user's computer, never bundled or re-hosted by us.
// Digest taken from a fresh download of the URL below.
const BASIC_ID = 'kitten-nano-en-v0_8-fp32';
const BASIC_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kitten-nano-en-v0_8-fp32.tar.bz2';
const BASIC_SHA256 = '16092117bfe591ddcd58d078e1454603b8e1caea46f85653b2c2efae76bd883e';
const BASIC_VOICE_BYTES = 63815222;
const BASIC_UNPACKED_BYTES = 78_100_000;
export const BASIC_VOICE_MB = Math.ceil(BASIC_VOICE_BYTES / 1e6);
export const BASIC_MODEL_FILE = 'model.fp32.onnx';
const BASIC_REQUIRED = [BASIC_MODEL_FILE, TTS_VOICES_FILE, TTS_TOKENS_FILE, 'LICENSE', `${TTS_DATA_DIR}/phontab`, `${TTS_DATA_DIR}/en_dict`, `${TTS_DATA_DIR}/lang/gmw/en-US`];

/** Holds the archive's one folder; an install replaces it whole. */
const basicRoot = (userData: string): string => path.join(voiceRoot(userData), 'basic-voice');
/** The folder sherpa is given. */
export const basicModelDir = (userData: string): string => path.join(basicRoot(userData), BASIC_ID);

export function basicFileSet(userData: string): VoiceFileSet {
  return {
    id: `${BASIC_ID}@${BASIC_SHA256.slice(0, 12)}`, label: 'the YouCoded basic voice', rootDir: basicRoot(userData), innerDir: BASIC_ID, files: [],
    archive: { url: BASIC_URL, digest: { algo: 'sha256' as const, encoding: 'hex' as const, digest: BASIC_SHA256 }, bytes: BASIC_VOICE_BYTES, unpackedBytes: BASIC_UNPACKED_BYTES, requiredRelPaths: BASIC_REQUIRED },
  };
}

// Other languages: KittenTTS 2 nano (Apache-2.0), fetched from KittenML at a fixed
// commit, converted locally (kitten-pack.ts). Without the English voice, the same
// espeak-ng-data is fetched alone.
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
/** Where the pronunciation data may be, best first. */
export const speechDataDirs = (userData: string): string[] => [path.join(basicModelDir(userData), TTS_DATA_DIR), path.join(speechDataRoot(userData), TTS_DATA_DIR)];
export function speechDataFileSet(userData: string): VoiceFileSet {
  return {
    id: `espeak-ng-data@${SPEECH_DATA_SHA256.slice(0, 12)}`, label: 'the pronunciation data', rootDir: speechDataRoot(userData), innerDir: TTS_DATA_DIR, files: [],
    archive: { url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/espeak-ng-data.tar.bz2', digest: hex(SPEECH_DATA_SHA256), bytes: SPEECH_DATA_BYTES, unpackedBytes: 18_000_000, requiredRelPaths: ['phontab', 'phonindex', 'phondata', 'intonations'] },
  };
}

/** One language's converted voice folder. */
export const modelDirFor = (userData: string, lang: BasicLang): string => (lang === 'en' ? basicModelDir(userData) : path.join(packRoot(userData, lang), lang));
export function packFileSet(userData: string, lang: PackLang): VoiceFileSet {
  const p = PACKS[lang];
  return {
    // Bump `c1` when kitten-pack.ts output changes, so packs are rebuilt.
    id: `kitten-2-nano-${lang}@${p.model.slice(0, 12)}-c1`, label: 'the voice', rootDir: packRoot(userData, lang), innerDir: lang,
    files: [
      { rel: PACK_MODEL_FILE, url: `${PACK_URL}/kitten_tts_2_nano_${lang}.onnx`, digest: hex(p.model), bytes: PACK_MODEL_BYTES },
      { rel: 'voices.npz', url: `${PACK_URL}/voices_${lang}.npz`, digest: hex(p.voices), bytes: p.voicesBytes },
      { rel: 'vocab.json', url: `${PACK_URL}/vocab.json`, digest: hex(PACK_VOCAB_SHA256), bytes: PACK_VOCAB_BYTES },
    ],
    finish: { run: (dir) => convertKittenPack(dir, { model: PACK_MODEL_FILE, espeak: p.espeak, speakers: BASIC_VOICES_BY_LANG[lang].map((v) => v.id.split('/')[1]) }), makes: [TTS_VOICES_FILE, TTS_TOKENS_FILE] },
  };
}
/** Download size shown to the person, MB. */
export function packMb(lang: PackLang, withSpeechData: boolean): number { return Math.ceil((PACK_MODEL_BYTES + PACKS[lang].voicesBytes + PACK_VOCAB_BYTES + (withSpeechData ? SPEECH_DATA_BYTES : 0)) / 1e6); }
