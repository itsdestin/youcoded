// The read-aloud voice, pinned (card 267, read-aloud tiers, design §9): the YouCoded basic voice (KittenTTS). Same discipline as voice-pin.ts: a digest and the exact paths that
// must exist, so a changed upstream fails loudly instead of installing a folder that cannot speak.
// (Kokoro, the bigger ~104 MB voice, was dropped 2026-12-21 on the owner's word; kokoro-cleanup.ts deletes what it left on computers.)
import * as path from 'path';
import { voiceRoot } from './voice-pin';
import type { VoiceFileSet } from './voice-assets';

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
