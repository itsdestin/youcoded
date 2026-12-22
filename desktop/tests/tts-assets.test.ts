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

import { unpackTarBz2 } from '../src/main/voice/tar-bz2'; // in-process stand-in for the worker: the app itself never decodes on its main thread (unpack-off-main-thread.test.ts)
import { VoiceAssets, type VoiceFileSet, type VoiceAssetProgress, type VoiceFetch } from '../src/main/voice/voice-assets';
import { VOICE_WRAPPERS } from '../src/main/voice/voice-pin';
import { BASIC_VOICE_DOWNLOAD_MB } from '../src/shared/tts-types';
import { basicFileSet, basicModelDir, BASIC_VOICE_MB, BASIC_MODEL_FILE } from '../src/main/voice/tts-pin';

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

describe('two voices at once, and a last step', () => {
  it('takes turns, so two languages downloading together never delete each other\'s shared runtime, and runs the last step before the voice counts as installed', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    const other: VoiceFileSet = { ...set, id: 'second', rootDir: path.join(userData, 'voice', 'second'), innerDir: 'second',
      finish: { run: async (d) => { fs.writeFileSync(path.join(d, 'made.bin'), 'x'); fs.rmSync(path.join(d, 'tokens.txt')); }, makes: ['made.bin'] } };
    await Promise.all([assets.installFileSet(set, () => {}), assets.installFileSet(other, () => {})]);
    expect([assets.fileSetInstalled(set), assets.fileSetInstalled(other)]).toEqual([true, true]);
    expect(fetched.filter((u) => u === fixtures.runtime.url)).toHaveLength(1);
    fs.rmSync(path.join(other.rootDir, 'second', 'made.bin'));
    expect(assets.fileSetInstalled(other)).toBe(false);
  });
  it('a download that goes silent gives up, says so, and lets the next voice through', async () => {
    const silent: VoiceFetch = async (url) => (url.endsWith('dead') ? new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } }), { status: 200 }) : fetchStub(url));
    const assets = new VoiceAssets(userData, silent, undefined, undefined, 50);
    const dead: VoiceFileSet = { ...set, id: 'dead', rootDir: path.join(userData, 'voice', 'dead'), files: [{ ...set.files[0], url: 'https://m.test/dead', bytes: 100 }] };
    const first = assets.installFileSet(dead, () => {}); const second = assets.installFileSet(set, () => {});
    await expect(first).rejects.toThrow(/nothing arrived/);
    await second;
    expect(assets.fileSetInstalled(set)).toBe(true);
  });
  it('a last step that fails installs nothing and does not block the next download', async () => {
    const assets = new VoiceAssets(userData, fetchStub);
    const bad: VoiceFileSet = { ...set, id: 'bad', rootDir: path.join(userData, 'voice', 'bad'), finish: { run: async () => { throw new Error('not as pinned'); }, makes: [] } };
    await expect(assets.installFileSet(bad, () => {})).rejects.toThrow('not as pinned');
    expect(fs.existsSync(bad.rootDir)).toBe(false);
    await assets.installFileSet(set, () => {});
    expect(assets.fileSetInstalled(set)).toBe(true);
  });
});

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
    expect(fetched.filter((u) => !u.includes('.test/'))).toEqual([]);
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

describe('VoiceAssets file sets published as one .tar.bz2 (a voice archive)', () => {
  let arcSet: VoiceFileSet; let arcBytes: Buffer;
  beforeEach(() => {
    const stage = path.join(tmp, 'stage-voice'); fs.mkdirSync(path.join(stage, 'kv', 'espeak-ng-data'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'kv', 'model.int8.onnx'), 'model'); fs.writeFileSync(path.join(stage, 'kv', 'voices.bin'), 'voices');
    fs.writeFileSync(path.join(stage, 'kv', 'tokens.txt'), 'tok'); fs.writeFileSync(path.join(stage, 'kv', 'espeak-ng-data', 'phontab'), 'tab');
    fs.writeFileSync(path.join(stage, 'kv', 'LICENSE'), 'Apache');
    const out = path.join(tmp, 'kv.tar.bz2'); execFileSync(TAR_BIN, ['-cjf', out, '-C', stage, 'kv']);
    arcBytes = fs.readFileSync(out); served.set('https://m.test/kv.tar.bz2', arcBytes);
    arcSet = {
      id: 'kv-test', label: 'the read-aloud voice', rootDir: path.join(userData, 'voice', 'tts-model'), innerDir: 'kv', files: [],
      archive: { url: 'https://m.test/kv.tar.bz2', digest: { algo: 'sha256', encoding: 'hex', digest: sha(arcBytes, 'sha256', 'hex') }, bytes: arcBytes.length, unpackedBytes: 1000,
        requiredRelPaths: ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data/phontab', 'LICENSE'] },
    };
  });
  it('downloads the one archive, unpacks it in place, and counts as installed', async () => {
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    const events: VoiceAssetProgress[] = [];
    await assets.installFileSet(arcSet, (p) => events.push(p));
    expect(fs.readFileSync(path.join(arcSet.rootDir, 'kv', 'espeak-ng-data', 'phontab'), 'utf8')).toBe('tab');
    expect(assets.fileSetInstalled(arcSet)).toBe(true);
    expect(fetched.filter((u) => u === 'https://m.test/kv.tar.bz2').length).toBe(1);
    expect(events.map((e) => e.phase).indexOf('unpacking')).toBeLessThan(events.map((e) => e.phase).indexOf('ready'));
    expect(fs.readdirSync(path.join(userData, 'voice')).sort()).toEqual(['runtime', 'tts-model']); // no archive or scratch left
  });
  it('refuses an archive whose fingerprint is wrong and installs nothing', async () => {
    served.set('https://m.test/kv.tar.bz2', Buffer.from('tampered'));
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    await expect(assets.installFileSet(arcSet, () => {})).rejects.toThrow(/did not download correctly/);
    expect(fs.existsSync(arcSet.rootDir)).toBe(false);
  });
  it('fails plainly when the archive lacks a required file', async () => {
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    await expect(assets.installFileSet({ ...arcSet, archive: { ...arcSet.archive!, requiredRelPaths: ['nope.bin'] } }, () => {})).rejects.toThrow(/did not contain/);
    expect(fs.existsSync(arcSet.rootDir)).toBe(false);
  });
  it('says the disk is too full before downloading, counting the unpacked size too', async () => {
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    (assets as any).freeBytes = async () => arcBytes.length + 10; // room for the download, not for unpacking it
    await expect(assets.installFileSet(arcSet, () => {})).rejects.toThrow(/not enough free space/i);
    expect(fetched.filter((u) => u.includes('kv.tar.bz2'))).toEqual([]);
  });
  it('Remove voice deletes it', async () => {
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    await assets.installFileSet(arcSet, () => {});
    await assets.removeFileSet(arcSet);
    expect(assets.fileSetInstalled(arcSet)).toBe(false);
  });
});

describe('voice installs that replace an older set in the same folder', () => {
  it('a leftover Piper install (another set id) is not mistaken for this voice, and is replaced whole when this installs', async () => {
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    const old: VoiceFileSet = { ...set, id: 'vits-piper-en_US-ljspeech-medium@34f390d' };
    await assets.installFileSet(old, () => {});
    expect(assets.fileSetInstalled(old)).toBe(true);
    const stage = path.join(tmp, 'stage-k'); fs.mkdirSync(path.join(stage, 'kv'), { recursive: true }); fs.writeFileSync(path.join(stage, 'kv', 'a.txt'), 'a');
    const arc = path.join(tmp, 'k.tar.bz2'); execFileSync(TAR_BIN, ['-cjf', arc, '-C', stage, 'kv']);
    const bytes = fs.readFileSync(arc); served.set('https://m.test/k.tar.bz2', bytes);
    const next: VoiceFileSet = { ...set, id: 'kv', innerDir: 'kv', files: [], archive: { url: 'https://m.test/k.tar.bz2', digest: { algo: 'sha256', encoding: 'hex', digest: sha(bytes, 'sha256', 'hex') }, bytes: bytes.length, unpackedBytes: 10, requiredRelPaths: ['a.txt'] } };
    expect(assets.fileSetInstalled(next)).toBe(false);
    await assets.installFileSet(next, () => {});
    expect(fs.readdirSync(next.rootDir).filter((n) => !n.startsWith('.'))).toEqual(['kv']); // the old voice's folder is gone
  });
  it('the pinned JS wrapper list requires the speech-making half, so a layout change fails at unpack', () => {
    expect(VOICE_WRAPPERS.requiredRelPaths).toContain('package/non-streaming-tts.js');
  });
});

// 2026-12-21: the YouCoded basic voice is KittenTTS nano v0.8 (fp32), from the sherpa-onnx release, run by the runtime voice typing also uses. Kokoro, the bigger voice, was dropped the same day. (It was eSpeak NG as WebAssembly until then.)
describe('the YouCoded basic voice download (KittenTTS)', () => {
  it('pins the exact archive from the sherpa-onnx release, with its sha256 and real size', () => {
    const b = basicFileSet('/u');
    expect(b.archive!.url).toBe('https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kitten-nano-en-v0_8-fp32.tar.bz2');
    expect(b.archive!.digest).toEqual({ algo: 'sha256', encoding: 'hex', digest: '16092117bfe591ddcd58d078e1454603b8e1caea46f85653b2c2efae76bd883e' });
    expect(b.archive!.bytes).toBe(63815222);
    expect(b.rootDir).toBe(path.join('/u', 'voice', 'basic-voice'));
    expect(b.innerDir).toBe('kitten-nano-en-v0_8-fp32');
    expect(basicModelDir('/u')).toBe(path.join('/u', 'voice', 'basic-voice', 'kitten-nano-en-v0_8-fp32'));
    expect(BASIC_MODEL_FILE).toBe('model.fp32.onnx');
    // The licence travels with the files; no eSpeak-era leftovers in the pin.
    expect(b.archive!.requiredRelPaths).toEqual(expect.arrayContaining(['model.fp32.onnx', 'voices.bin', 'tokens.txt', 'LICENSE', 'espeak-ng-data/phontab']));
    expect(JSON.stringify(b)).not.toMatch(/npmjs|espeak-ng-emscripten|standalone/);
  });
  it('the size the cards promise matches the real archive', () => {
    expect(BASIC_VOICE_MB).toBe(BASIC_VOICE_DOWNLOAD_MB);
    expect(BASIC_VOICE_MB).toBe(64);
  });
  it('downloads, unpacks and counts as installed only with the speech runtime (the one voice typing uses), keeping its licence file; an eSpeak-era folder is replaced whole', async () => {
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    // A leftover from the eSpeak build: same folder, different set id and layout.
    const old: VoiceFileSet = { ...basicFileSet(userData), id: 'espeak-ng-emscripten-0.3.5@6b0bac048e12', innerDir: 'package', archive: undefined, files: [] };
    fs.mkdirSync(path.join(old.rootDir, 'package'), { recursive: true }); fs.writeFileSync(path.join(old.rootDir, 'package', 'espeak-ng.js'), 'old');
    fs.writeFileSync(path.join(old.rootDir, '.complete'), JSON.stringify({ sherpaVersion: 'standalone', requiredRelPaths: ['package/espeak-ng.js'], archiveDigest: old.id }));
    const stage = path.join(tmp, 'stage-b'); fs.mkdirSync(path.join(stage, 'kitten-nano-en-v0_8-fp32', 'espeak-ng-data', 'lang', 'gmw'), { recursive: true });
    const inner = path.join(stage, 'kitten-nano-en-v0_8-fp32');
    for (const f of ['model.fp32.onnx', 'voices.bin', 'tokens.txt', 'LICENSE', 'espeak-ng-data/phontab', 'espeak-ng-data/en_dict', 'espeak-ng-data/lang/gmw/en-US']) fs.writeFileSync(path.join(inner, f), f);
    const arc = path.join(tmp, 'b.tar.bz2'); execFileSync(TAR_BIN, ['-cjf', arc, '-C', stage, 'kitten-nano-en-v0_8-fp32']);
    const bytes = fs.readFileSync(arc); served.set('https://m.test/b.tar.bz2', bytes);
    const b: VoiceFileSet = { ...basicFileSet(userData), archive: { ...basicFileSet(userData).archive!, url: 'https://m.test/b.tar.bz2', digest: { algo: 'sha256', encoding: 'hex', digest: sha(bytes, 'sha256', 'hex') }, bytes: bytes.length } };
    expect(assets.fileSetInstalled(b)).toBe(false);
    await assets.installFileSet(b, () => {});
    expect(fetched).toContain('https://m.test/b.tar.bz2');
    expect(fetched.length).toBeGreaterThan(1); // the runtime came with it: this voice is not standalone
    expect(assets.fileSetInstalled(b)).toBe(true);
    expect(fs.readFileSync(path.join(b.rootDir, 'kitten-nano-en-v0_8-fp32', 'LICENSE'), 'utf8')).toBe('LICENSE');
    expect(fs.existsSync(path.join(b.rootDir, 'package'))).toBe(false); // the eSpeak files are gone
  });
  it('a wrong fingerprint installs nothing', async () => {
    served.set('https://m.test/b.tar.bz2', Buffer.from('tampered'));
    const b: VoiceFileSet = { ...basicFileSet(userData), archive: { ...basicFileSet(userData).archive!, url: 'https://m.test/b.tar.bz2' } };
    const assets = new VoiceAssets(userData, fetchStub, unpackTarBz2);
    await expect(assets.installFileSet(b, () => {})).rejects.toThrow(/did not download correctly/);
    expect(assets.fileSetInstalled(b)).toBe(false);
  });
});
