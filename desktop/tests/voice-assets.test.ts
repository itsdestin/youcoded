// Voice asset downloads (src/main/voice/voice-assets.ts): a half-unpacked folder is never
// ready; a fingerprint mismatch names expected and actual (SHA-512/base64 from npm,
// SHA-256/hex from the model release); a missing pinned file fails loudly; "unpacking" comes
// before "ready"; no other program runs. Fetch is stubbed with real tiny .tgz archives.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { parse as parseYaml } from 'yaml';
import { voiceVocabularyAssetPath, verifyVoiceVocabularyAsset } from '../src/main/voice/voice-recognizer-vocabulary';
import { execFileSync } from 'child_process';

// vi.hoisted with getters: the mock is hoisted above the imports, but the archives and their
// digests exist only after beforeEach.
const fixtures = vi.hoisted(() => ({
  runtime: null as any,
  wrappers: null as any,
  model: null as any,
  /** Flip to make pickRuntime() answer null, i.e. Windows-on-ARM. */
  unsupported: false,
}));

vi.mock('../src/main/voice/voice-pin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/voice/voice-pin')>();
  return {
    ...actual,
    get VOICE_RUNTIMES() { return [fixtures.runtime]; },
    get VOICE_WRAPPERS() { return fixtures.wrappers; },
    get VOICE_MODEL_FILES() { return fixtures.model.files; },
    get VOICE_MODEL_BYTES() { return fixtures.model.bytes; },
    get VOICE_MODEL_ID() { return fixtures.model.id; },
    get MODEL_REQUIRED_REL_PATHS() { return fixtures.model.requiredRelPaths; },
    pickRuntime: () => (fixtures.unsupported ? null : fixtures.runtime),
    totalDownloadBytes: (r: { bytes: number }) => r.bytes + fixtures.wrappers.bytes + fixtures.model.bytes,
  };
});

import { VoiceAssets, sharedVoiceAssets } from '../src/main/voice/voice-assets';
import type { VoiceAssetProgress, VoiceFetch, VoiceFileSet } from '../src/main/voice/voice-assets';
import { MODEL_DIR_NAME, SHERPA_VERSION, voiceRoot } from '../src/main/voice/voice-pin';
import { diskFullRig } from './helpers/disk-full-writer';

describe('bundled contextual tokenizer resource', () => {
  it('packages the pinned original vocabulary and attribution at the path the host passes to the worker', async () => {
    const desktop = path.resolve(__dirname, '..');
    const builder = parseYaml(fs.readFileSync(path.join(desktop, 'electron-builder.yml'), 'utf8'));
    const entry = builder.extraResources.find((r: { to: string }) => r.to === 'voice');
    expect(entry).toEqual({ from: 'resources/voice', to: 'voice', filter: ['**/*'] });
    const devAsset = voiceVocabularyAssetPath(desktop);
    expect(devAsset).toBe(path.join(desktop, entry.from, 'parakeet-tdt-v3.vocab'));
    expect(await verifyVoiceVocabularyAsset(devAsset)).toBe(devAsset);
    const bytes = fs.readFileSync(devAsset);
    expect(bytes.length).toBe(101024);
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe('41130ff456706304a1adec782ccc9e003c4d417e8e324353d281be958cac4e17');
    const packagedRoot = path.resolve(desktop, 'fake-package-resources');
    expect(voiceVocabularyAssetPath(desktop, packagedRoot)).toBe(path.join(packagedRoot, entry.to, path.basename(devAsset)));
    const attribution = fs.readFileSync(path.join(desktop, entry.from, 'ATTRIBUTION.md'), 'utf8');
    expect(attribution).toContain('NVIDIA');
    expect(attribution).toContain('CC BY 4.0');
    expect(attribution).toContain('541d1f99c6b0c3cd0b11a95167540bb8edefd82b');
    expect(attribution).toContain('No vocabulary generation');
  });
});

/** A one-file .tgz whose entry is named exactly `name`, traversal included. The header is
 *  written by hand: `tar --transform` is GNU-only. */
function tarballWithEntry(name: string, content: string): Buffer {
  const body = Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  const put = (text: string, at: number, len: number) => header.write(text.slice(0, len - 1), at, 'utf8');
  const octal = (n: number, at: number, len: number) => put(n.toString(8).padStart(len - 1, '0'), at, len);
  put(name, 0, 100);
  octal(0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
  octal(body.length, 124, 12); octal(Math.floor(Date.now() / 1000), 136, 12);
  header[156] = '0'.charCodeAt(0);            // typeflag: a regular file
  put('ustar', 257, 6); header.write('00', 263);
  // The checksum is computed with its own field read as eight spaces.
  header.fill(0x20, 148, 156);
  let sum = 0; for (const b of header) sum += b;
  put(sum.toString(8).padStart(6, '0'), 148, 7); header[154] = 0; header[155] = 0x20;
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  // Two zero blocks end the archive.
  return zlib.gzipSync(Buffer.concat([header, body, pad, Buffer.alloc(1024)]));
}

const TAR_BIN = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar';

let tmp: string;
let userData: string;
let served: Map<string, string>;

function digestOf(file: string, algo: 'sha256' | 'sha512', encoding: 'hex' | 'base64'): string {
  return crypto.createHash(algo).update(fs.readFileSync(file)).digest(encoding);
}

/** A real .tgz rooted at `package/`, like every npm tarball. */
function makeTgz(dir: string, name: string, files: Record<string, string>): string {
  const stage = path.join(dir, `stage-${name}`);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(stage, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(stage, rel), body);
  }
  const out = path.join(dir, `${name}.tgz`);
  execFileSync(TAR_BIN, ['-czf', out, '-C', stage, 'package']);
  return out;
}

/** One plain model file, served as itself — no archive of any kind. */
function makeModelFile(dir: string, name: string, body: string): string {
  const out = path.join(dir, `model-${name}`);
  fs.writeFileSync(out, body);
  return out;
}

/** fetch stub serving the fixture files by URL, honouring Range resume. */
const fetchServing: VoiceFetch = async (url, init) => {
  const file = served.get(url);
  if (!file) return new Response(null, { status: 404 });
  const buf = fs.readFileSync(file);
  const range = init?.headers?.Range;
  const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
  if (start >= buf.length) return new Response(null, { status: 416 });
  const body = buf.subarray(start);
  return new Response(new Blob([body]).stream(), {
    status: start > 0 ? 206 : 200,
    headers: { 'content-length': String(body.length) },
  });
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-assets-'));
  userData = path.join(tmp, 'userData');
  fixtures.unsupported = false;

  const runtimeTgz = makeTgz(tmp, 'runtime', {
    'package/sherpa-onnx.node': 'not-really-an-addon',
    'package/libonnxruntime.so': 'shared-library',
    'package/package.json': '{"name":"sherpa-onnx-linux-x64"}',
  });
  const wrapperTgz = makeTgz(tmp, 'wrappers', {
    'package/sherpa-onnx.js': 'module.exports = {};',
    'package/non-streaming-asr.js': 'module.exports = {};',
    'package/addon.js': 'module.exports = require("./sherpa-onnx.node");',
    'package/package.json': '{"name":"sherpa-onnx-node","main":"sherpa-onnx.js"}',
  });
  const modelBodies: Record<string, string> = {
    'encoder.int8.onnx': 'encoder', 'decoder.int8.onnx': 'decoder',
    'joiner.int8.onnx': 'joiner', 'tokens.txt': 'tokens',
  };
  const modelPaths = Object.fromEntries(
    Object.entries(modelBodies).map(([name, body]) => [name, makeModelFile(tmp, name, body)]),
  );

  fixtures.runtime = {
    platform: process.platform, arch: process.arch, npmPackage: 'sherpa-onnx-test',
    label: 'the speech runtime',
    url: 'https://registry.test/runtime.tgz',
    // npm's shape: SHA-512 in base64.
    digest: { algo: 'sha512', encoding: 'base64', digest: digestOf(runtimeTgz, 'sha512', 'base64') },
    bytes: fs.statSync(runtimeTgz).size,
    requiredRelPaths: ['package/sherpa-onnx.node'],
  };
  fixtures.wrappers = {
    npmPackage: 'sherpa-onnx-node',
    label: 'the speech runtime',
    url: 'https://registry.test/wrappers.tgz',
    digest: { algo: 'sha512', encoding: 'base64', digest: digestOf(wrapperTgz, 'sha512', 'base64') },
    bytes: fs.statSync(wrapperTgz).size,
    requiredRelPaths: ['package/sherpa-onnx.js', 'package/non-streaming-asr.js', 'package/addon.js'],
  };
  const modelFiles = Object.keys(modelBodies).map((name) => ({
    name,
    url: `https://models.test/${name}`,
    // The model's shape: SHA-256 in hex.
    digest: { algo: 'sha256', encoding: 'hex', digest: digestOf(modelPaths[name], 'sha256', 'hex') },
    bytes: fs.statSync(modelPaths[name]).size,
  }));
  fixtures.model = {
    files: modelFiles,
    bytes: modelFiles.reduce((n, f) => n + f.bytes, 0),
    id: modelFiles[0].digest.digest,
    requiredRelPaths: Object.keys(modelBodies).map((n) => `${MODEL_DIR_NAME}/${n}`),
  };

  served = new Map<string, string>([
    [fixtures.runtime.url, runtimeTgz],
    [fixtures.wrappers.url, wrapperTgz],
    ...modelFiles.map((f) => [f.url, modelPaths[f.name]] as [string, string]),
  ]);
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

describe('VoiceAssets — installing', () => {
  it('downloads both halves, unpacks them, and reports unpacking BEFORE ready', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    const events: VoiceAssetProgress[] = [];
    const installed = await assets.install((p) => events.push(p));

    // Both halves really landed, at the paths voice-pin.ts promises.
    expect(fs.existsSync(installed.addonPath)).toBe(true);
    expect(fs.existsSync(installed.wrapperEntryPath)).toBe(true);
    expect(fs.readFileSync(path.join(installed.modelDir, 'tokens.txt'), 'utf8')).toBe('tokens');
    // The wrappers were unpacked ON TOP of the runtime, in the same folder —
    // which is what makes their relative require('./sherpa-onnx.node') resolve.
    expect(path.dirname(installed.addonPath)).toBe(path.dirname(installed.wrapperEntryPath));

    // Phase order: downloading… → unpacking → ready, never the other way round.
    const phases = events.map((e) => e.phase);
    expect(phases).toContain('downloading');
    expect(phases.indexOf('unpacking')).toBeGreaterThan(-1);
    expect(phases.indexOf('unpacking')).toBeLessThan(phases.indexOf('ready'));
    expect(phases[phases.length - 1]).toBe('ready');

    // The percentage is over BOTH halves combined and ends at 100.
    const downloads = events.filter((e): e is Extract<VoiceAssetProgress, { phase: 'downloading' }> => e.phase === 'downloading');
    const total = fixtures.runtime.bytes + fixtures.wrappers.bytes + fixtures.model.bytes;
    expect(downloads[0].totalBytes).toBe(total);
    expect(downloads[downloads.length - 1].percent).toBe(100);

    // Scratch and part-files are gone; the markers are in place.
    expect(fs.readdirSync(installed.voiceRoot).sort()).toEqual(['model', 'runtime']);
    expect(assets.installed()).not.toBeNull();
  });

  // Racing installs would delete each other's scratch folders, so the second must join.
  it('a second Download while one is running joins it instead of racing it', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    const [a, b] = await Promise.all([assets.install(() => {}), assets.install(() => {})]);
    // Both callers got a real install, and there is exactly one of everything.
    expect(fs.existsSync(a.addonPath)).toBe(true);
    expect(b.addonPath).toBe(a.addonPath);
    expect(fs.readdirSync(a.voiceRoot).sort()).toEqual(['model', 'runtime']);
    expect(assets.installed()).not.toBeNull();
  });

  // A complete part-file is reused; a resume request on it would 416 and restart from zero.
  it('reuses a part-file that is already complete instead of fetching it again', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    await assets.install(() => {});               // one clean install to get the bytes
    const served: string[] = [];
    const counting: typeof fetchServing = (url, init) => { served.push(String(url)); return fetchServing(url, init); };

    // Wipe only the unpacked halves, and leave the model's part-files behind, whole.
    const root = assets.paths().voiceRoot;
    fs.mkdirSync(root, { recursive: true });
    for (const f of fixtures.model.files) {
      // The whole file, straight from the same stub the installer would use.
      const whole = Buffer.from(await (await fetchServing(f.url)).arrayBuffer());
      fs.writeFileSync(path.join(root, `${f.name}.download`), whole);
    }
    fs.rmSync(path.join(root, 'model'), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'runtime'), { recursive: true, force: true });

    await new VoiceAssets(userData, counting).install(() => {});
    // The runtime halves were fetched; not one model file was, because they
    // were all already here — on the real model that is 639 MB not re-fetched.
    for (const f of fixtures.model.files) {
      expect(served, `${f.name} was fetched again`).not.toContain(f.url);
    }
  });

  // WHY: a part-file that is the right SIZE but the wrong bytes (a bad write, a swapped
  // file) is thrown away and fetched again WITHOUT the user seeing an error. Treating
  // "right size" as "done" would make this a "did not download correctly" + Retry.
  it('silently re-fetches a part-file that is the right size but the wrong bytes, ending ready', async () => {
    const root = voiceRoot(userData);
    fs.mkdirSync(root, { recursive: true });
    const f = fixtures.model.files[0];
    fs.writeFileSync(path.join(root, `${f.name}.download`), Buffer.alloc(f.bytes, 0x58));
    const fetched: string[] = [];
    const counting: VoiceFetch = (url, init) => { fetched.push(String(url)); return fetchServing(url, init); };
    const events: VoiceAssetProgress[] = [];
    const installed = await new VoiceAssets(userData, counting).install((p) => events.push(p));
    expect(fetched).toContain(f.url);
    expect(events.some((e) => e.phase === 'error')).toBe(false);
    expect(events[events.length - 1].phase).toBe('ready');
    expect(fs.readFileSync(path.join(installed.modelDir, f.name))).toEqual(fs.readFileSync(served.get(f.url)!));
  });

  it('is idempotent — a second install returns straight away with ready', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    await assets.install(() => {});
    const events: VoiceAssetProgress[] = [];
    await assets.install((p) => events.push(p));
    expect(events).toEqual([{ phase: 'ready' }]);
  });
});

describe('VoiceAssets — cancelling a download', () => {
  it('rejects at once, asks for nothing more, and a later download finishes', async () => {
    const stop = new AbortController();
    const asked: string[] = [];
    let hang = true;
    // The first model file never answers: the state a Cancel is pressed in.
    const fetchImpl: VoiceFetch = (url, init) => {
      asked.push(url);
      if (!hang || !url.startsWith('https://models.test/')) return fetchServing(url, init);
      return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError'))));
    };
    const assets = new VoiceAssets(userData, fetchImpl);
    const running = assets.install(() => {}, stop.signal);
    await vi.waitFor(() => expect(asked.some((u) => u.startsWith('https://models.test/'))).toBe(true));
    const before = asked.length;
    stop.abort();
    await expect(running).rejects.toThrow(/abort/i);
    expect(asked.length).toBe(before);
    hang = false;
    await assets.install(() => {});
    expect(assets.installed()).not.toBeNull();
  });
});

describe('VoiceAssets — a half-unpacked folder is never ready', () => {
  it('answers null while an unpack is still in its .unpacking scratch folder', () => {
    // Exactly the on-disk state a crash mid-unpack leaves: every file present,
    // but under the scratch name and with no marker. The real folder is absent.
    const scratch = path.join(userData, 'voice', 'runtime.unpacking', 'package');
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'sherpa-onnx.node'), 'x');
    expect(new VoiceAssets(userData, fetchServing).installed()).toBeNull();
  });

  it('answers null when the marker is there but a promised file is gone', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    const installed = await assets.install(() => {});
    expect(assets.installed()).not.toBeNull();
    fs.rmSync(path.join(installed.modelDir, 'encoder.int8.onnx'));
    expect(assets.installed()).toBeNull();
  });

  it('answers null when the marker itself is missing', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    const installed = await assets.install(() => {});
    fs.rmSync(path.join(path.dirname(path.dirname(installed.addonPath)), '.complete'));
    expect(assets.installed()).toBeNull();
  });

  it('writes the marker with the pinned version, so a pin bump reinstalls', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    await assets.install(() => {});
    const marker = JSON.parse(
      fs.readFileSync(path.join(userData, 'voice', 'model', '.complete'), 'utf8'),
    );
    expect(marker.sherpaVersion).toBe(SHERPA_VERSION);
    expect(marker.requiredRelPaths).toContain(`${MODEL_DIR_NAME}/tokens.txt`);
  });
});

describe('VoiceAssets — after the engine fails to load, damaged files bring the download back', () => {
  it.each([['cut short', 'tok'], ['emptied', '']])('a file %s is no longer counted as installed', async (_how, left) => {
    const assets = new VoiceAssets(userData, fetchServing);
    const installed = await assets.install(() => {});
    fs.writeFileSync(path.join(installed.modelDir, 'tokens.txt'), left);
    expect(assets.installed()).not.toBeNull(); // every file is still there
    expect(await assets.removeIfDamaged()).toBe(true);
    expect(assets.installed()).toBeNull();
  });
  it('whole files are left alone, whatever made the load fail', async () => {
    const assets = new VoiceAssets(userData, fetchServing);
    await assets.install(() => {});
    expect(await assets.removeIfDamaged()).toBe(false);
    expect(assets.installed()).not.toBeNull();
  });
});

describe('VoiceAssets — a bad fingerprint names both numbers', () => {
  it('reports the exact mismatch for npm\'s SHA-512/base64 shape', async () => {
    const realDigest = fixtures.runtime.digest.digest;
    const wrong = 'AAAA' + realDigest.slice(4);
    fixtures.runtime.digest = { algo: 'sha512', encoding: 'base64', digest: wrong };

    const assets = new VoiceAssets(userData, fetchServing);
    await expect(assets.install(() => {})).rejects.toThrow(/SHA-512 fingerprint \(base64\)/);
    // Both numbers, spelled out: what was expected and what actually arrived.
    await expect(assets.install(() => {})).rejects.toThrow(new RegExp(escapeRe(wrong)));
    await expect(assets.install(() => {})).rejects.toThrow(new RegExp(escapeRe(realDigest)));
    expect(assets.installed()).toBeNull();
  });

  it('reports the exact mismatch for the model\'s SHA-256/hex shape', async () => {
    // Corrupt the LAST model file, so the three before it have already landed.
    const bad = fixtures.model.files[fixtures.model.files.length - 1];
    const realDigest = bad.digest.digest;
    const wrong = 'dead' + realDigest.slice(4);
    bad.digest = { algo: 'sha256', encoding: 'hex', digest: wrong };

    const assets = new VoiceAssets(userData, fetchServing);
    const events: VoiceAssetProgress[] = [];
    await expect(assets.install((p) => events.push(p))).rejects.toThrow(/SHA-256 fingerprint \(hex\)/);
    const failure = events.find((e) => e.phase === 'error') as Extract<VoiceAssetProgress, { phase: 'error' }>;
    expect(failure.message).toContain(wrong);
    expect(failure.message).toContain(realDigest);
    // The CORRUPT file is discarded — otherwise a retry would "resume" it forever
    // and never recover. Every good part-file is deliberately kept, so a retry
    // does not re-download what already arrived intact.
    const parts = fs.readdirSync(path.join(userData, 'voice')).filter((f) => f.endsWith('.download'));
    expect(parts).not.toContain(`${bad.name}.download`);
    // two runtime archives + the three model files that were fine
    expect(parts).toHaveLength(2 + fixtures.model.files.length - 1);
  });
});

describe('VoiceAssets — a stale pinned layout is caught', () => {
  it('fails with the pinned path when the runtime archive lost its addon', async () => {
    fixtures.runtime.requiredRelPaths = ['package/sherpa-onnx-renamed.node'];
    const assets = new VoiceAssets(userData, fetchServing);
    await expect(assets.install(() => {})).rejects.toThrow(
      /did not contain package\/sherpa-onnx-renamed\.node — this version of YouCoded expects a file that is not there/,
    );
    // And nothing half-installed survives the failure.
    expect(assets.installed()).toBeNull();
    expect(fs.existsSync(path.join(userData, 'voice', 'runtime'))).toBe(false);
    expect(fs.existsSync(path.join(userData, 'voice', 'runtime.unpacking'))).toBe(false);
  });

  it('fails with the pinned path when the model no longer has a file it promised', async () => {
    fixtures.model.requiredRelPaths = [`${MODEL_DIR_NAME}/encoder.fp16.onnx`];
    const assets = new VoiceAssets(userData, fetchServing);
    await expect(assets.install(() => {})).rejects.toThrow(
      /did not contain .*encoder\.fp16\.onnx — this version of YouCoded expects a file that is not there/,
    );
    expect(fs.existsSync(path.join(userData, 'voice', 'model'))).toBe(false);
  });
});

describe('VoiceAssets — a computer voice cannot run on', () => {
  it('says so instead of failing a download nobody could have won', async () => {
    fixtures.unsupported = true;
    const assets = new VoiceAssets(userData, fetchServing);
    const events: VoiceAssetProgress[] = [];
    await expect(assets.install((p) => events.push(p))).rejects.toThrow(/not available on this computer/);
    expect(events).toEqual([{ phase: 'error', message: expect.stringContaining('not available on this computer') }]);
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

describe('the install runs no other program', () => {
  // Installing needs no terminal or external program. The "runs no other program" half is held
  // by oxlint no-restricted-imports and the ast-grep rule voice-assets-runs-no-other-program;
  // this is the behaviour half.

  it('unpacks the npm tarball itself, correctly', async () => {
    // The real proof that dropping `tar` did not drop the unpacking: install
    // against real gzipped tars and read the files back out.
    const assets = new VoiceAssets(userData, fetchServing);
    await assets.install(() => {});
    const runtime = path.join(userData, 'voice', 'runtime', 'package');
    expect(fs.readFileSync(path.join(runtime, 'sherpa-onnx.node'), 'utf8')).toBe('not-really-an-addon');
    expect(fs.readFileSync(path.join(runtime, 'libonnxruntime.so'), 'utf8')).toBe('shared-library');
    // The wrappers were unpacked ON TOP: their package.json wins, which is what
    // makes `require('./sherpa-onnx.node')` resolve with no node_modules around.
    expect(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')).toContain('sherpa-onnx-node');
  });

  it('refuses an archive that tries to write outside the folder', async () => {
    // A pinned digest says the bytes are the ones that were published; it does
    // not say the publisher meant well. Path traversal is refused regardless.
    const stage = path.join(tmp, 'evil-stage');
    fs.mkdirSync(path.join(stage, 'package'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'package', 'x'), 'x');
    const evil = path.join(tmp, 'evil.tgz');
    fs.writeFileSync(evil, tarballWithEntry('../../escaped', 'x'));

    fixtures.wrappers.url = 'https://registry.test/evil.tgz';
    fixtures.wrappers.digest = { algo: 'sha512', encoding: 'base64', digest: digestOf(evil, 'sha512', 'base64') };
    fixtures.wrappers.bytes = fs.statSync(evil).size;
    fixtures.wrappers.requiredRelPaths = [];
    served.set(fixtures.wrappers.url, evil);

    await expect(new VoiceAssets(userData, fetchServing).install(() => {}))
      .rejects.toThrow(/points outside the folder being installed into/);
    expect(fs.existsSync(path.join(userData, 'voice', 'escaped'))).toBe(false);
  });
});

describe('VoiceAssets when the disk fills up', () => {
  // WHY: half a gigabyte makes disk-full a real path. A write error raised outside
  // a write callback must fail the install saying there is no room (printed next
  // to Retry), never crash the app, and never report ready.
  it.each(['mid-stream', 'on-finish'] as const)('a disk-full error (%s) fails the install saying there is no room and is not ready', async (mode) => {
    const rig = diskFullRig(mode);
    const assets = new VoiceAssets(userData, async () => rig.response(), undefined, rig.openWrite);
    const events: VoiceAssetProgress[] = [];
    await expect(assets.install((p) => events.push(p))).rejects.toThrow(/not enough free space/);
    expect(events[events.length - 1]).toEqual({ phase: 'error', message: expect.stringContaining('not enough free space') });
    expect(assets.installed()).toBeNull();
  });
});

describe('VoiceAssets — a hiccup in the download', () => {
  /** Fails the first `times` requests the way `how` says, then serves normally. */
  const flaky = (times: number, how: (url: string) => Promise<Response>) => {
    const calls: string[] = [];
    const fetch: VoiceFetch = async (url, init) => { calls.push(url); return calls.length <= times ? how(url) : fetchServing(url, init); };
    return { fetch, calls };
  };
  const quick = (fetch: VoiceFetch) => new VoiceAssets(userData, fetch, undefined, undefined, undefined, [1, 1, 1]);

  it('tries again by itself after a dropped connection or a server error', async () => {
    const drop = flaky(2, async () => { throw new Error('net::ERR_NETWORK_CHANGED'); });
    await quick(drop.fetch).install(() => {});
    const busy = flaky(1, async () => new Response(null, { status: 503 }));
    fs.rmSync(userData, { recursive: true, force: true });
    await quick(busy.fetch).install(() => {});
    expect(quick(busy.fetch).installed()).not.toBeNull();
  });

  it('carries on from where a short answer ended instead of throwing the part away', async () => {
    const ranges: string[] = [];
    let cut = false;
    const fetch: VoiceFetch = async (url, init) => {
      if (init?.headers?.Range) ranges.push(init.headers.Range);
      if (cut) return fetchServing(url, init);
      cut = true;
      const whole = fs.readFileSync(served.get(url)!);
      return new Response(new Blob([whole.subarray(0, 10)]).stream(), { status: 200, headers: { 'content-length': String(whole.length) } });
    };
    await quick(fetch).install(() => {});
    expect(ranges[0]).toBe('bytes=10-');
    expect(quick(fetch).installed()).not.toBeNull();
  });

  it('gives up after a few tries with the real reason, and does not retry a file that is not there', async () => {
    const down = flaky(99, async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); });
    await expect(quick(down.fetch).install(() => {})).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/);
    expect(down.calls).toHaveLength(4);
    const gone = flaky(99, async () => new Response(null, { status: 404 }));
    await expect(quick(gone.fetch).install(() => {})).rejects.toThrow(/HTTP 404/);
    expect(gone.calls).toHaveLength(1);
  });
});

// Voice typing and Read aloud share the speech runtime folder, its archive and its scratch folder.
describe('VoiceAssets — voice typing and Read aloud downloading at once', () => {
  const set = (id: string): VoiceFileSet => {
    const file = makeModelFile(tmp, id, id);
    served.set(`https://m.test/${id}`, file);
    return { id, label: id, rootDir: path.join(voiceRoot(userData), id), innerDir: id,
      files: [{ rel: 'voice.onnx', url: `https://m.test/${id}`, digest: { algo: 'sha256', encoding: 'hex', digest: digestOf(file, 'sha256', 'hex') }, bytes: id.length }] };
  };

  it('one installer serves both, so they take turns and the runtime is fetched once', async () => {
    const calls: string[] = [];
    const assets = sharedVoiceAssets(userData, (url, init) => { calls.push(url); return fetchServing(url, init); });
    expect(sharedVoiceAssets(userData)).toBe(assets);
    const a = set('en'), b = set('es');
    // Queued behind each other in one breath: none may wait on one that is waiting on it.
    await Promise.all([assets.installFileSet(a, () => {}), assets.installFileSet(b, () => {}), assets.install(() => {})]);
    expect(assets.installed()).not.toBeNull();
    expect(assets.fileSetInstalled(a) && assets.fileSetInstalled(b)).toBe(true);
    expect(calls.filter((u) => u === fixtures.runtime.url)).toHaveLength(1);
  });

  // Two voices need the same pronunciation data: cancelling one must not fail the other, and the second Cancel must answer.
  const hanging = () => {
    const asked: string[] = [];
    const state = { hang: true };
    const fetchImpl: VoiceFetch = (url, init) => {
      asked.push(url);
      if (!state.hang || !url.startsWith('https://m.test/')) return fetchServing(url, init);
      return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError'))));
    };
    return { asked, state, assets: new VoiceAssets(userData, fetchImpl) };
  };

  it('cancelling the download that started a shared set does not fail the one that joined it', async () => {
    const { asked, state, assets } = hanging();
    const data = set('data');
    const stop = new AbortController();
    const first = assets.installFileSet(data, () => {}, stop.signal);
    const second = assets.installFileSet(data, () => {}, new AbortController().signal);
    await vi.waitFor(() => expect(asked).toContain('https://m.test/data'));
    state.hang = false;
    stop.abort();
    await expect(first).rejects.toThrow(/abort/i);
    await second;
    expect(assets.fileSetInstalled(data)).toBe(true);
  });

  it('a Cancel on the joined download answers at once and leaves the first running', async () => {
    const { asked, assets } = hanging();
    const data = set('data');
    const keep = new AbortController();
    const first = assets.installFileSet(data, () => {}, keep.signal);
    const stop = new AbortController();
    const second = assets.installFileSet(data, () => {}, stop.signal);
    await vi.waitFor(() => expect(asked).toContain('https://m.test/data'));
    stop.abort();
    await expect(second).rejects.toThrow(/abort/i);
    expect(keep.signal.aborted).toBe(false);
    keep.abort();
    await expect(first).rejects.toThrow(/abort/i);
  });
});

describe('VoiceAssets — voice typing on a disk already too full', () => {
  it('says so before downloading anything', async () => {
    const calls: string[] = [];
    const assets = new VoiceAssets(userData, (url, init) => { calls.push(url); return fetchServing(url, init); });
    (assets as any).freeBytes = async () => 10;
    await expect(assets.install(() => {})).rejects.toThrow(/not enough free space/i);
    expect(calls).toEqual([]);
  });
});
