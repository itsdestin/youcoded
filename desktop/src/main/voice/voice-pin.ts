// The one place voice typing's runtime (npm) and Parakeet model are pinned: each
// with a digest AND the paths that must exist after unpacking, so an upstream
// layout change fails loudly. A bump re-runs the commands beside each digest.
// Digests carry algo/encoding (npm: SHA-512 base64; releases: SHA-256 hex).
import * as path from 'path';

/** Native addon and JS wrappers move together. */
export const SHERPA_VERSION = '1.13.7';

/** Engine name shown to the user. */
export const VOICE_ENGINE_LABEL = 'Parakeet TDT 0.6B v3';

export interface DigestPin {
  algo: 'sha256' | 'sha512';
  encoding: 'hex' | 'base64';
  digest: string;
}

export interface VoiceArchive {
  /** Used in user-visible error messages. */
  label: string;
  url: string;
  digest: DigestPin;
  /** Download bytes, pinned so the percentage is known before the first byte. */
  bytes: number;
  /** Stale-layout tripwire; must not be empty. */
  requiredRelPaths: string[];
}

export interface VoiceRuntimePin extends VoiceArchive {
  platform: 'win32' | 'darwin' | 'linux';
  arch: 'x64' | 'arm64' | 'ia32';
  npmPackage: string;
  /** Addon path in the archive: rooted at `package/`, shared libraries flat beside it. */
}

function npmTarballUrl(pkg: string, version: string): string {
  return `https://registry.npmjs.org/${pkg}/-/${pkg}-${version}.tgz`;
}

// Digests: `curl -s https://registry.npmjs.org/<pkg>/<version> | python3 -c
//   'import sys,json;d=json.load(sys.stdin);print(d["dist"]["integrity"])'`
// Sizes: `curl -s -r 0-0 -D - -o /dev/null <tarball url>` → Content-Range total.
// No `win-arm64`: sherpa-onnx publishes none (`unsupportedReason()`).
const VOICE_RUNTIMES: VoiceRuntimePin[] = [
  {
    platform: 'linux', arch: 'x64', npmPackage: 'sherpa-onnx-linux-x64',
    label: 'the speech runtime',
    url: npmTarballUrl('sherpa-onnx-linux-x64', SHERPA_VERSION),
    digest: { algo: 'sha512', encoding: 'base64', digest: 'npmxn5WwmAmlthgBhmbZ33t3i2j4mJwQt46dMEb3j7d41y1/uJrjrVAfa/DkvV+vn49ZWfcQ2UEWDipaZBVhuw==' },
    bytes: 10810981,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  },
  {
    platform: 'linux', arch: 'arm64', npmPackage: 'sherpa-onnx-linux-arm64',
    label: 'the speech runtime',
    url: npmTarballUrl('sherpa-onnx-linux-arm64', SHERPA_VERSION),
    digest: { algo: 'sha512', encoding: 'base64', digest: 'TFCVpXyTh69buhOtTS8KIfkRXOVKY4Y1qjAktSItrKS4A0chnnrlXO5bKWoNAPeI6fMxTF/uvMYbYgcvjEMfNg==' },
    bytes: 13605393,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  },
  {
    platform: 'win32', arch: 'x64', npmPackage: 'sherpa-onnx-win-x64',
    label: 'the speech runtime',
    url: npmTarballUrl('sherpa-onnx-win-x64', SHERPA_VERSION),
    digest: { algo: 'sha512', encoding: 'base64', digest: 'wBV1o+/zgsMrOjfCFIgGrH6S28xq6CqRCLSavCOjTZ6cqr80yGc07DUHxqsHFPZvfoJU+2JF5L2l3gyWFWoWdQ==' },
    bytes: 8705089,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  },
  {
    platform: 'win32', arch: 'ia32', npmPackage: 'sherpa-onnx-win-ia32',
    label: 'the speech runtime',
    url: npmTarballUrl('sherpa-onnx-win-ia32', SHERPA_VERSION),
    digest: { algo: 'sha512', encoding: 'base64', digest: 'sTwtpxPQ76XLn0giAbvknIDEDKD3XXi2mo2AVROEucf1pIK1DjQl+LjLkalTeFoQqbC4J3xGx/g+xgcHQD1dsw==' },
    bytes: 7572131,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  },
  {
    platform: 'darwin', arch: 'x64', npmPackage: 'sherpa-onnx-darwin-x64',
    label: 'the speech runtime',
    url: npmTarballUrl('sherpa-onnx-darwin-x64', SHERPA_VERSION),
    digest: { algo: 'sha512', encoding: 'base64', digest: 'N3o+T+wn9WaQmsKV5DD8bTHdo+WN2+sXwmZcGJZiDjtOMR2zFz7uVCZnYCmEAMgvChC+oHcF5RvEEKcRCAu6Pw==' },
    bytes: 11151181,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  },
  {
    platform: 'darwin', arch: 'arm64', npmPackage: 'sherpa-onnx-darwin-arm64',
    label: 'the speech runtime',
    url: npmTarballUrl('sherpa-onnx-darwin-arm64', SHERPA_VERSION),
    digest: { algo: 'sha512', encoding: 'base64', digest: '5NCE50hAvr3n2pdett0SgfPBJXaFZE0bqHwbHyiq+IKZ8Ids0l4M0VrG+ImGYIafCwie+oC3uAJ+pKj9xg/k+w==' },
    bytes: 10015211,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  },
];

/** The JS half of sherpa-onnx, unpacked SECOND onto the runtime: its loader finds
 *  `./sherpa-onnx.node` beside it, and its package.json must win. */
export const VOICE_WRAPPERS: VoiceArchive & { npmPackage: string } = {
  npmPackage: 'sherpa-onnx-node',
  label: 'the speech runtime',
  url: npmTarballUrl('sherpa-onnx-node', SHERPA_VERSION),
  digest: { algo: 'sha512', encoding: 'base64', digest: '0XGV7arGngBCnol0m8OLyqlnaUm19Q1KmetVj1DDBdymXa1upmAHZDwNdN47gjsEhqE5hXUEyc1vRQoXrNhNVg==' },
  bytes: 11954,
  // non-streaming-tts.js is read aloud's: fail at unpack, not first use.
  requiredRelPaths: ['package/sherpa-onnx.js', 'package/non-streaming-asr.js', 'package/non-streaming-tts.js', 'package/addon.js'],
};

export const MODEL_DIR_NAME = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8';

/** The model's upstream home. WHY a commit and never `main`: upstream re-exports the files in place, and a
 *  download that then fails its pinned digest can never succeed (every new install, 2026-11-07 on). Re-pin
 *  the commit, sizes and digests together. */
const MODEL_REV = '2bda32ec70b097a55adaa07d9a7173915b43cc78';
const MODEL_BASE_URL =
  `https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/${MODEL_REV}`;

/** Named once, so a re-pin can't pass tests and fail at load. */
export const MODEL_FILES = {
  encoder: 'encoder.int8.onnx',
  decoder: 'decoder.int8.onnx',
  joiner: 'joiner.int8.onnx',
  tokens: 'tokens.txt',
} as const;

/** One model file. Not the .tar.bz2 (smaller) because unpacking it needs a bzip2
 *  program many computers lack. */
export interface VoiceModelFile {
  name: string;
  url: string;
  digest: DigestPin;
  bytes: number;
}

/** Sizes and digests: `curl -sSL <url> | sha256sum` and the Content-Range total. */
export const VOICE_MODEL_FILES: VoiceModelFile[] = [
  {
    name: MODEL_FILES.encoder,
    url: `${MODEL_BASE_URL}/${MODEL_FILES.encoder}`,
    digest: { algo: 'sha256', encoding: 'hex', digest: 'acfc2b4456377e15d04f0243af540b7fe7c992f8d898d751cf134c3a55fd2247' },
    bytes: 652184281,
  },
  {
    name: MODEL_FILES.decoder,
    url: `${MODEL_BASE_URL}/${MODEL_FILES.decoder}`,
    digest: { algo: 'sha256', encoding: 'hex', digest: '179e50c43d1a9de79c8a24149a2f9bac6eb5981823f2a2ed88d655b24248db4e' },
    bytes: 11845275,
  },
  {
    name: MODEL_FILES.joiner,
    url: `${MODEL_BASE_URL}/${MODEL_FILES.joiner}`,
    digest: { algo: 'sha256', encoding: 'hex', digest: '3164c13fc2821009440d20fcb5fdc78bff28b4db2f8d0f0b329101719c0948b3' },
    bytes: 6355277,
  },
  {
    name: MODEL_FILES.tokens,
    url: `${MODEL_BASE_URL}/${MODEL_FILES.tokens}`,
    digest: { algo: 'sha256', encoding: 'hex', digest: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    bytes: 93939,
  },
];

export const MODEL_REQUIRED_REL_PATHS = VOICE_MODEL_FILES.map((f) => `${MODEL_DIR_NAME}/${f.name}`);

const VOICE_MODEL_BYTES = VOICE_MODEL_FILES.reduce((n, f) => n + f.bytes, 0);

/** Model identity for the marker: the encoder's digest. */
export const VOICE_MODEL_ID = VOICE_MODEL_FILES[0].digest.digest;

/** The percentage covers all downloads, so the bar never restarts. */
export function totalDownloadBytes(runtime: VoiceRuntimePin): number {
  return runtime.bytes + VOICE_WRAPPERS.bytes + VOICE_MODEL_BYTES;
}

export function pickRuntime(platform: NodeJS.Platform | string, arch: string): VoiceRuntimePin | null {
  return VOICE_RUNTIMES.find((r) => r.platform === platform && r.arch === arch) ?? null;
}

/** Why voice can't run here, or null. Names the actual machine. */
export function unsupportedReason(platform: NodeJS.Platform | string, arch: string): string | null {
  if (pickRuntime(platform, arch)) return null;
  return `Voice typing is not available on this computer (${platform} ${arch}) — the speech engine is not published for it.`;
}

// Disk layout: pure path functions so worker and service agree.

/** Per-machine, never synced. Listed in docs/MAP.md's on-disk state. */
export function voiceRoot(userDataPath: string): string {
  return path.join(userDataPath, 'voice');
}

/** Unpacked addon + JS wrappers. */
export function runtimeDir(userDataPath: string): string {
  return path.join(voiceRoot(userDataPath), 'runtime');
}

/** The native addon; nothing else may rebuild this path. */
export function addonPath(userDataPath: string): string {
  return path.join(runtimeDir(userDataPath), 'package', 'sherpa-onnx.node');
}

/** JS wrapper entry. */
export function wrapperEntryPath(userDataPath: string): string {
  return path.join(runtimeDir(userDataPath), 'package', 'sherpa-onnx.js');
}

/** The model directory sherpa's config wants. */
export function modelDir(userDataPath: string): string {
  return path.join(voiceRoot(userDataPath), 'model', MODEL_DIR_NAME);
}
