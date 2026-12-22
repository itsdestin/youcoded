// One-time removal of the dropped Kokoro voice's files (src/main/voice/kokoro-cleanup.ts): only Kokoro's folder goes, nothing else in the app's voice folder.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeLeftoverKokoro } from '../src/main/voice/kokoro-cleanup';

let userData: string;
const put = (rel: string) => { const f = path.join(userData, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); };
beforeEach(() => { userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro-clean-')); });
afterEach(() => fs.rmSync(userData, { recursive: true, force: true }));

describe('removeLeftoverKokoro', () => {
  it('removes the Kokoro model folder and its marker, and leaves the speech runtime, voice typing\'s model, the basic voice and other files alone', async () => {
    put('voice/tts-model/kokoro-int8-en-v0_19/model.int8.onnx'); put('voice/tts-model/kokoro-int8-en-v0_19/espeak-ng-data/phontab'); put('voice/tts-model/.complete');
    put('voice/runtime/package/x.js'); put('voice/model/m.bin'); put('voice/basic-voice/kitten-nano-en-v0_8-fp32/model.fp32.onnx'); put('voice/basic-voice/.complete');
    put('settings.json');
    const logs: string[] = [];
    const removed = await removeLeftoverKokoro(userData, (m) => logs.push(m));
    expect(fs.existsSync(path.join(userData, 'voice', 'tts-model'))).toBe(false);
    for (const keep of ['voice/runtime/package/x.js', 'voice/model/m.bin', 'voice/basic-voice/kitten-nano-en-v0_8-fp32/model.fp32.onnx', 'voice/basic-voice/.complete', 'settings.json']) expect(fs.existsSync(path.join(userData, keep))).toBe(true);
    expect(removed.some((p) => p.endsWith('kokoro-int8-en-v0_19'))).toBe(true);
    expect(logs.join('\n')).toMatch(/removed leftover Kokoro voice files.*kokoro-int8-en-v0_19/);
  });

  it('inside tts-model it deletes only kokoro-* folders: anything else there (and so the folder itself) stays', async () => {
    put('voice/tts-model/kokoro-int8-en-v0_19/model.int8.onnx'); put('voice/tts-model/something-else/keep.txt');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/tts-model/kokoro-int8-en-v0_19'))).toBe(false);
    expect(fs.existsSync(path.join(userData, 'voice/tts-model/something-else/keep.txt'))).toBe(true);
  });

  it('also clears a half-finished Kokoro download or unpack, and does nothing (and logs nothing) when there is nothing to remove', async () => {
    const logs: string[] = [];
    expect(await removeLeftoverKokoro(userData, (m) => logs.push(m))).toEqual([]);
    expect(logs).toEqual([]);
    put('voice/tts-model.download/part.bin'); put('voice/tts-model.unpacking/a');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/tts-model.download'))).toBe(false);
    expect(fs.existsSync(path.join(userData, 'voice/tts-model.unpacking'))).toBe(false);
  });

  it('an odd shape in the voice folder is ignored, never thrown', async () => {
    // WHY a file where the folder should be: readdir on it fails, which must not escape.
    put('voice/tts-model');
    const logs: string[] = [];
    await expect(removeLeftoverKokoro(userData, (m) => logs.push(m))).resolves.toEqual([]);
  });

  it('a folder left with only the .complete marker (an earlier run removed the kokoro folders) is removed', async () => {
    put('voice/tts-model/.complete');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/tts-model'))).toBe(false);
  });

  it('removes the old eSpeak basic voice (package/espeak-ng.js) and its marker, but never the Kitten install', async () => {
    put('voice/basic-voice/package/espeak-ng.js'); put('voice/basic-voice/package/espeak-ng.data'); put('voice/basic-voice/.complete');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/basic-voice'))).toBe(false);
  });

  it('leaves a Kitten basic voice completely alone, even beside an eSpeak leftover folder', async () => {
    put('voice/basic-voice/kitten-nano-en-v0_8-fp32/model.fp32.onnx'); put('voice/basic-voice/.complete');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/basic-voice/kitten-nano-en-v0_8-fp32/model.fp32.onnx'))).toBe(true);
    expect(fs.existsSync(path.join(userData, 'voice/basic-voice/.complete'))).toBe(true);
    // a folder named package WITHOUT the eSpeak file is not eSpeak's, so it stays
    put('voice/basic-voice/package/other.txt');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/basic-voice/package/other.txt'))).toBe(true);
    put('voice/basic-voice/package/espeak-ng.js');
    await removeLeftoverKokoro(userData);
    expect(fs.existsSync(path.join(userData, 'voice/basic-voice/package'))).toBe(false);
    expect(fs.existsSync(path.join(userData, 'voice/basic-voice/kitten-nano-en-v0_8-fp32/model.fp32.onnx'))).toBe(true);
  });
});
