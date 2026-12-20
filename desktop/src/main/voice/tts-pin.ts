// The built-in read-aloud voice, pinned (card 267, read-aloud tiers, design §9). Same discipline as voice-pin.ts: a digest and the exact paths that
// must exist, so a changed upstream fails loudly instead of installing a folder that cannot speak.
//
// WHY this voice: Kokoro v0.19 (int8), 11 speakers, English, run by the sherpa-onnx runtime voice typing already downloads. It replaced Piper
// "en_US-ljspeech-medium" on 2026-12-13 (owner: "our local ai voice model (kokoro)"): it sounds noticeably more natural and has eleven voices.
//  - Licence: the archive's own LICENSE file is the Apache License 2.0 text (verified 2026-12-13, sha256 cfc7749b...3d30); its README points to the
//    model card hexgrad/Kokoro-82M, which is Apache-2.0; sherpa-onnx is Apache-2.0 too. Free to use and ship, with the licence kept beside the files
//    (it is: LICENSE is unpacked into the voice folder). That LICENSE is the UNFILLED Apache template ("Copyright [yyyy] [name of copyright owner]"), so
//    the real licence source is the upstream model card https://huggingface.co/hexgrad/Kokoro-82M (Apache-2.0), which the archive's README links.
//  - espeak-ng-data (checked 2026-12-13, 360 files, 12 MB): this is the data half of espeak-ng, which is GPL-3.0-or-later (dictionaries such as en_dict, phoneme
//    tables, lang/ and voices/ files); the archive carries NO licence text for it. The old Piper voice pulled the same kind of espeak-ng-data (a trimmed English
//    subset, from csukuangfj/vits-piper-en_US-ljspeech-medium), so this is no new exposure, only a bigger set. It is plain data read by the Apache-2.0
//    sherpa-onnx runtime, and YouCoded does not bundle or re-host it: the computer fetches it straight from k2-fsa's GitHub release, so k2-fsa is the
//    distributor and carries the GPL notice duty. A user-side download is therefore fine as built. If the app ever ships or mirrors these files itself,
//    that is a redistribution: the GPL-3.0 text and espeak-ng's source offer must travel with them (owner decision; not a lawyer's opinion).
//  - Where it comes from: the sherpa-onnx release asset below. It is published ONLY as this one .tar.bz2 (no per-file mirror of the int8 model exists),
//    so the download is the archive, checked against its sha256 before it is unpacked in-app (tar-bz2.ts; no bzip2 program needed).
//  - Size: the download is 103,248,205 bytes (about 103 MB; 98.5 MiB) and it unpacks to about 158 MB (134 MB model, 5.8 MB voices, 12 MB speech data).
//    The earlier "under 100 MB" promise became "about 105 MB" with the voice change (READ_ALOUD_VOICE_LIMIT_MB); plus ~11 MB of runtime if voice typing
//    has not already put it on the computer.
//  - All of espeak-ng-data is kept (360 files, 12 MB): the British voices use en-GB phoneme tables, and trimming to English-US (as Piper's was) would
//    mispronounce them.
// Digest: the archive downloaded fresh from the URL below and `sha256sum`-ed, 2026-12-13. Inner files, same day: model.int8.onnx e0530c50...1641 (134,186,977 bytes),
// voices.bin a372c67b...23ad (5,755,904), tokens.txt 4f31c712...7f7b.
import * as path from 'path';
import { voiceRoot } from './voice-pin';
import type { VoiceFileSet } from './voice-assets';

const TTS_MODEL_ID = 'kokoro-int8-en-v0_19';
const ARCHIVE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-en-v0_19.tar.bz2';
const ARCHIVE_SHA256 = 'c9f0dd393615805b0bab050c340834d5e684e732aec91c0e860cd30e982c08bd';
/** The archive's size, and what it unpacks to (158,269,440 bytes of tar, rounded up), for the free-space check. */
export const TTS_MODEL_BYTES = 103248205;
const TTS_UNPACKED_BYTES = 158_300_000;
/** The size the first-time card is allowed to promise (rounded up). */
export const TTS_MODEL_MB = Math.ceil(TTS_MODEL_BYTES / 1e6);

export const TTS_MODEL_FILE = 'model.int8.onnx';
export const TTS_VOICES_FILE = 'voices.bin';
export const TTS_TOKENS_FILE = 'tokens.txt';
export const TTS_DATA_DIR = 'espeak-ng-data';
/** What must exist after unpacking (inside the archive's top folder). */
const TTS_REQUIRED = [TTS_MODEL_FILE, TTS_VOICES_FILE, TTS_TOKENS_FILE, 'LICENSE', `${TTS_DATA_DIR}/phontab`, `${TTS_DATA_DIR}/en_dict`, `${TTS_DATA_DIR}/lang/gmw/en-US`];

/** `<userData>/voice/tts-model` — beside voice typing's model, deleted with nothing else. */
const ttsRoot = (userData: string): string => path.join(voiceRoot(userData), 'tts-model');
/** The folder sherpa is told about: it holds the model, voices.bin, tokens.txt and espeak-ng-data. */
export const ttsModelDir = (userData: string): string => path.join(ttsRoot(userData), TTS_MODEL_ID);

/** The pinned voice as the downloader understands it: one archive, unpacked in place. */
export function ttsFileSet(userData: string): VoiceFileSet {
  return {
    // WHY the id has the digest: a re-pinned archive is a different voice, so an old folder is replaced rather than served. A leftover Piper folder from
    // before 2026-12-13 has another id, counts as "not downloaded", and is deleted when this installs (rootDir is replaced whole) or on Remove voice.
    id: `${TTS_MODEL_ID}@${ARCHIVE_SHA256.slice(0, 12)}`, label: 'the read-aloud voice', rootDir: ttsRoot(userData), innerDir: TTS_MODEL_ID, files: [],
    archive: { url: ARCHIVE_URL, digest: { algo: 'sha256' as const, encoding: 'hex' as const, digest: ARCHIVE_SHA256 }, bytes: TTS_MODEL_BYTES, unpackedBytes: TTS_UNPACKED_BYTES, requiredRelPaths: TTS_REQUIRED },
  };
}

/** How many pieces of sound the voice may make beyond the last one the page finished playing (the worker's bound; the service mirrors it to know when the voice is waiting on the page). */
export const TTS_AHEAD = 3;
