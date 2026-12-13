// The built-in read-aloud voice, pinned (card 267 task 9, design §9). Same discipline as voice-pin.ts: a digest per file and the
// exact paths that must exist, so a changed upstream fails loudly instead of installing a folder that cannot speak.
//
// WHY this voice: Piper "en_US-ljspeech-medium" (a VITS model, run by the sherpa-onnx runtime voice typing already downloads).
//  - Licence: the voice is trained on the LJ Speech recordings, which the Piper voices repo's model card states are "public domain"
//    (https://huggingface.co/rhasspy/piper-voices/blob/main/en/en_US/ljspeech/medium/MODEL_CARD); Piper itself is MIT; sherpa-onnx is Apache-2.0.
//    The other Piper voices checked (amy: "See URL", lessac: Blizzard 2013 licence) carry terms, so they were not chosen.
//  - Size: the whole download is about 64 MB (63.5 MB model + 0.8 MB of speech data), under the approved "under 100 MB"
//    (deck WB-choices "voice-size"); with the 11 MB runtime from voice typing, if that is not on the machine yet, still under 100 MB.
//  - Files come from the Hugging Face mirror csukuangfj/vits-piper-en_US-ljspeech-medium at the pinned commit below
//    (sherpa-onnx's own model list, https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html).
//  - Only the English half of espeak-ng-data is pinned (en_dict, the shared phoneme tables, lang/gmw/en and en-US): measured 2026-12-13,
//    this speaks identically to the full 359-file folder, and it turns 359 downloads into 10. Consequence: it reads English; other
//    languages would be mispronounced.
// Digests: each file downloaded at COMMIT and `sha256sum`-ed, 2026-12-13.
import * as path from 'path';
import { voiceRoot } from './voice-pin';
import type { VoiceFileSet } from './voice-assets';

export const TTS_MODEL_ID = 'vits-piper-en_US-ljspeech-medium';
export const TTS_VOICE_LABEL = 'Built-in voice';
const COMMIT = '34f390d13b9edbaa30c339127de0f9c4c5948c90';
const BASE_URL = `https://huggingface.co/csukuangfj/${TTS_MODEL_ID}/resolve/${COMMIT}`;

export interface TtsFile { rel: string; bytes: number; sha256: string }
export const TTS_FILES: TtsFile[] = [
  { rel: 'en_US-ljspeech-medium.onnx', bytes: 63531507, sha256: '8ceba58a4b540d4e7e7e24ad079cf0d92762a4fd334e059f12940787c6c37b3d' },
  { rel: 'tokens.txt', bytes: 940, sha256: 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d' },
  { rel: 'espeak-ng-data/en_dict', bytes: 166944, sha256: '71bd330ba8a2e3e8076e631508208ef49449d6147c17b7bd2b4b1e1468292e35' },
  { rel: 'espeak-ng-data/intonations', bytes: 2040, sha256: '3f8af65fd3eda9759a10f021d61361c120871f463515229c925995c7f90918cc' },
  { rel: 'espeak-ng-data/lang/gmw/en', bytes: 140, sha256: '4605d5330801de3641c6e366d15f129ea1f5ffbce8722642aba01ace07ab9c83' },
  { rel: 'espeak-ng-data/lang/gmw/en-US', bytes: 257, sha256: '41534c2a22df5dd4f1052ff9e1a33a3ea7bff5a26b5c02bdad5ba8ddb7524704' },
  { rel: 'espeak-ng-data/phondata', bytes: 550424, sha256: '4e0288957874029a8c3c9f41a8f517ad4bf18127046decbdd4b9d1d6807ce3a3' },
  { rel: 'espeak-ng-data/phondata-manifest', bytes: 21821, sha256: '7b387af0702c7cf0b61f0bead68feded0bd8e1620729b0b252e76acbc30d3813' },
  { rel: 'espeak-ng-data/phonindex', bytes: 39074, sha256: '3ca7b8fa3b42624e4b0f152707e7a39245fce569aa99ea47c055d9e622fcf0c4' },
  { rel: 'espeak-ng-data/phontab', bytes: 55796, sha256: '886f3fa402cb0ba73d483aa8ad000af47a6b7cc06293c75a97913fba68a530f6' },
];
export const TTS_MODEL_BYTES = TTS_FILES.reduce((n, f) => n + f.bytes, 0);
/** The size the first-time card is allowed to promise. */
export const TTS_MODEL_MB = Math.ceil(TTS_MODEL_BYTES / 1e6);

export const TTS_MODEL_FILE = 'en_US-ljspeech-medium.onnx';
export const TTS_TOKENS_FILE = 'tokens.txt';
export const TTS_DATA_DIR = 'espeak-ng-data';

export const ttsFileUrl = (rel: string): string => `${BASE_URL}/${rel.split('/').map(encodeURIComponent).join('/')}`;
/** `<userData>/voice/tts-model` — beside voice typing's model, deleted with nothing else. */
export const ttsRoot = (userData: string): string => path.join(voiceRoot(userData), 'tts-model');
/** The folder sherpa is told about: it holds the model, tokens.txt and espeak-ng-data. */
export const ttsModelDir = (userData: string): string => path.join(ttsRoot(userData), TTS_MODEL_ID);

/** The pinned voice as the downloader understands it (a set of files, folders kept). */
export function ttsFileSet(userData: string): VoiceFileSet {
  return {
    id: `${TTS_MODEL_ID}@${COMMIT}`, label: 'the read-aloud voice', rootDir: ttsRoot(userData), innerDir: TTS_MODEL_ID,
    files: TTS_FILES.map((f) => ({ rel: f.rel, url: ttsFileUrl(f.rel), digest: { algo: 'sha256' as const, encoding: 'hex' as const, digest: f.sha256 }, bytes: f.bytes })),
  };
}
