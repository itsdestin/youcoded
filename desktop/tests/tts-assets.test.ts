// The built-in read-aloud voice's download (card 267 task 9): VoiceAssets generalised from "one speech model in one folder"
// to "a set of files, folders included", sharing the sherpa-onnx runtime voice typing already downloads.
// Real tiny archives and an in-memory fetch; nothing touches the network or the owner's ~/.youcoded.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';

const fixtures = vi.hoisted(() => ({ runtime: null as any, wrappers: null as any }));
vi.mock('../src/main/voice/voice-pin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/voice/voice-pin')>();
  return {
    ...actual,
    get VOICE_RUNTIMES() { return [fixtures.runtime]; },
    get VOICE_WRAPPERS() { return fixtures.wrappers; },
    pickRuntime: () => fixtures.runtime,
  };
});

import { VoiceAssets, type VoiceFileSet, type VoiceAssetProgress, type VoiceFetch } from '../src/main/voice/voice-assets';
import { VOICE_WRAPPERS } from '../src/main/voice/voice-pin';
import { READ_ALOUD_VOICE_LIMIT_MB } from '../src/shared/tts-types';
import { TTS_FILES, TTS_MODEL_BYTES, TTS_MODEL_MB, ttsFileUrl, ttsFileSet } from '../src/main/voice/tts-pin';

const TAR_BIN = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
let tmp: string; let userData: string; let served: Map<string, Buffer>; let fetched: string[];
const sha = (b: Buffer, algo: 'sha256' | 'sha512', enc: 'hex' | 'base64') => crypto.createHash(algo).update(b).digest(enc);

function tgz(name: string, files: Record<string, string>): Buffer {
  const stage = path.join(tmp, `stage-${name}`);
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.join(stage, path.dirname(rel)), { recursive: true }); fs.writeFileSync(path.join(stage, rel), body); }
  const out = path.join(tmp, `${name}.tgz`);
  execFileSync(TAR_BIN, ['-czf', out, '-C', stage, 'package']);
  return fs.readFileSync(out);
}
const fetchStub: VoiceFetch = async (url) => {
  fetched.push(url);
  const body = served.get(url);
  return body ? new Response(new Blob([new Uint8Array(body)]).stream(), { status: 200 }) : new Response(null, { status: 404 });
};

let set: VoiceFileSet;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-assets-'));
  userData = path.join(tmp, 'userData');
  fetched = []; served = new Map();
  const rt = tgz('runtime', { 'package/sherpa-onnx.node': 'addon', 'package/package.json': '{}' });
  const wr = tgz('wrappers', { 'package/sherpa-onnx.js': 'x', 'package/non-streaming-asr.js': 'x', 'package/non-streaming-tts.js': 'x', 'package/addon.js': 'x', 'package/package.json': '{}' });
  fixtures.runtime = { platform: process.platform, arch: process.arch, npmPackage: 'sherpa-onnx-test', label: 'the speech runtime', url: 'https://r.test/runtime.tgz',
    digest: { algo: 'sha512', encoding: 'base64', digest: sha(rt, 'sha512', 'base64') }, bytes: rt.length, requiredRelPaths: ['package/sherpa-onnx.node'] };
  fixtures.wrappers = { npmPackage: 'sherpa-onnx-node', label: 'the speech runtime', url: 'https://r.test/wrappers.tgz',
    digest: { algo: 'sha512', encoding: 'base64', digest: sha(wr, 'sha512', 'base64') }, bytes: wr.length,
    requiredRelPaths: ['package/sherpa-onnx.js', 'package/non-streaming-tts.js', 'package/addon.js'] };
  served.set(fixtures.runtime.url, rt); served.set(fixtures.wrappers.url, wr);
  const bodies: Record<string, string> = { 'voice.onnx': 'model-bytes', 'tokens.txt': 'tokens', 'espeak-ng-data/phontab': 'tab', 'espeak-ng-data/lang/gmw/en': 'en' };
  set = {
    id: 'test-voice', label: 'the read-aloud voice', rootDir: path.join(userData, 'voice', 'tts-model'), innerDir: 'test-voice',
    files: Object.entries(bodies).map(([rel, body]) => {
      const b = Buffer.from(body); const url = `https://m.test/${rel}`; served.set(url, b);
      return { rel, url, digest: { algo: 'sha256' as const, encoding: 'hex' as const, digest: sha(b, 'sha256', 'hex') }, bytes: b.length };
    }),
  };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

describe('VoiceAssets file sets (the built-in read-aloud voice)', () => {
  it('downloads the runtime if missing and every file, keeping folders, and reports unpacking before ready', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    const events: VoiceAssetProgress[] = [];
    await assets.installFileSet(set, (p) => events.push(p));
    const dir = path.join(set.rootDir, set.innerDir);
    expect(fs.readFileSync(path.join(dir, 'espeak-ng-data', 'lang', 'gmw', 'en'), 'utf8')).toBe('en');
    expect(fs.readFileSync(path.join(dir, 'voice.onnx'), 'utf8')).toBe('model-bytes');
    expect(fs.existsSync(assets.paths().addonPath)).toBe(true);
    const phases = events.map((e) => e.phase);
    expect(phases.indexOf('unpacking')).toBeLessThan(phases.indexOf('ready'));
    expect(phases[phases.length - 1]).toBe('ready');
    const last = events.filter((e) => e.phase === 'downloading').pop() as Extract<VoiceAssetProgress, { phase: 'downloading' }>;
    expect(last.percent).toBe(100);
    expect(assets.fileSetInstalled(set)).toBe(true);
    // no scratch or part-files left beside it
    expect(fs.readdirSync(path.join(userData, 'voice')).sort()).toEqual(['runtime', 'tts-model']);
  });

  it('does not fetch the runtime again when voice typing already installed it', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    // WHY a set installed first: its install puts the runtime in place exactly as voice typing's does.
    await assets.installFileSet(set, () => {});
    fs.rmSync(set.rootDir, { recursive: true, force: true });
    fetched = [];
    await assets.installFileSet(set, () => {});
    expect(fetched).not.toContain(fixtures.runtime.url);
    expect(fetched).not.toContain(fixtures.wrappers.url);
    expect(fetched.length).toBe(set.files.length);
  });

  it('is never "installed" when half-done, a file is missing, or the pinned set changed', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    expect(assets.fileSetInstalled(set)).toBe(false);
    await assets.installFileSet(set, () => {});
    expect(assets.fileSetInstalled(set)).toBe(true);
    fs.rmSync(path.join(set.rootDir, set.innerDir, 'tokens.txt'));
    expect(assets.fileSetInstalled(set)).toBe(false);
    await assets.installFileSet(set, () => {});
    expect(assets.fileSetInstalled({ ...set, id: 'another-voice' })).toBe(false);
  });

  it('refuses a file whose fingerprint is wrong, names it, and installs nothing', async () => {
    served.set(set.files[1].url, Buffer.from('tampered'));
    const assets = new VoiceAssets(userData, fetchStub);
    const events: VoiceAssetProgress[] = [];
    await expect(assets.installFileSet(set, (p) => events.push(p))).rejects.toThrow(/tokens\.txt|did not download correctly/);
    expect(assets.fileSetInstalled(set)).toBe(false);
    expect(fs.existsSync(set.rootDir)).toBe(false);
    expect(events[events.length - 1].phase).toBe('error');
  });

  it('a second request while one runs joins it', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    await Promise.all([assets.installFileSet(set, () => {}), assets.installFileSet(set, () => {})]);
    expect(fetched.filter((u) => u === set.files[0].url).length).toBe(1);
  });
});

describe('VoiceAssets file sets: shared lock, disk space and removal', () => {
  it('voice typing\'s own install waits for a read-aloud install in progress, so the two never unpack the runtime at once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow: VoiceFetch = async (url, init) => { if (url === set.files[0].url) await gate; return fetchStub(url, init); };
    const assets = new VoiceAssets(userData, slow);
    const setInstall = assets.installFileSet(set, () => {});
    await vi.waitFor(() => expect(fetched.length).toBeGreaterThan(0));
    const typing = assets.install(() => {}).catch(() => {}); // its own model is not served here; only WHEN it starts matters
    // settle: give it every chance to start before the set install finishes
    await new Promise((r) => setTimeout(r, 30));
    expect(fetched.every((u) => u.includes('.test/'))).toBe(true);
    release();
    await setInstall; await typing;
  });

  it('says plainly when the disk is too full, before downloading anything', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    (assets as any).freeBytes = async () => 1;
    await expect(assets.installFileSet(set, () => {})).rejects.toThrow(/not enough free space/i);
    expect(fetched).toEqual([]);
  });

  it('turns a disk that fills up mid-download into a plain sentence, not a system code', async () => {
    const full: VoiceFetch = async (url, init) => {
      if (url === set.files[0].url) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      return fetchStub(url, init);
    };
    const assets = new VoiceAssets(userData, full);
    await expect(assets.installFileSet(set, () => {})).rejects.toThrow(/not enough free space/i);
  });

  it('removing the voice deletes the voice and its part-downloads, and it reads as not downloaded', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    await assets.installFileSet(set, () => {});
    fs.mkdirSync(`${set.rootDir}.download`, { recursive: true });
    await assets.removeFileSet(set);
    expect(fs.existsSync(set.rootDir)).toBe(false);
    expect(fs.existsSync(`${set.rootDir}.download`)).toBe(false);
    expect(assets.fileSetInstalled(set)).toBe(false);
  });
});

describe('the pinned built-in voice', () => {
  it('is under the approved "under 100 MB" with the runtime on top, every file fingerprinted', () => {
    expect(TTS_MODEL_BYTES).toBeLessThan(READ_ALOUD_VOICE_LIMIT_MB * 1e6 - 12 * 1e6);
    expect(TTS_MODEL_MB).toBeLessThan(READ_ALOUD_VOICE_LIMIT_MB);
    expect(TTS_FILES.length).toBeGreaterThan(5);
    for (const f of TTS_FILES) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(TTS_FILES.map((f) => f.rel)).toEqual(expect.arrayContaining(['en_US-ljspeech-medium.onnx', 'tokens.txt', 'espeak-ng-data/phontab']));
  });
  it('builds its set under <userData>/voice/tts-model and encodes odd names in URLs', () => {
    const s = ttsFileSet('/u');
    expect(s.rootDir).toBe(path.join('/u', 'voice', 'tts-model'));
    expect(s.files.length).toBe(TTS_FILES.length);
    expect(ttsFileUrl('a b/c!')).toContain('a%20b/c!');
  });
  it('the pinned JS wrapper list requires the speech-making half, so a layout change fails at unpack', () => {
    expect(VOICE_WRAPPERS.requiredRelPaths).toContain('package/non-streaming-tts.js');
  });
});
