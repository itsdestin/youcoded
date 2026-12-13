// Recordings (card 267 task 10): main writes the WAV the composer sends, in the chat's project folder, and refuses anything that is not one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { saveRecording, MAX_RECORDING_BYTES } from '../src/main/media/recording-store';
import { slicesToWav } from '../src/renderer/recording/wav';

let root: string; let home: string; let proj: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rec-store-'));
  home = path.join(root, 'home'); proj = path.join(root, 'proj');
  await fs.mkdir(home); await fs.mkdir(proj);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
const wav = (seconds = 2) => Buffer.from(slicesToWav([new Int16Array(16000 * seconds).fill(500).buffer as ArrayBuffer])).toString('base64');
const when = new Date(2026, 11, 13, 14, 5, 9);

describe('saveRecording', () => {
  it('writes the file into a Recordings folder inside the project and says its name and length', async () => {
    const r = await saveRecording({ cwd: proj, homeDir: home, wavBase64: wav(2), now: () => when });
    expect(r).toMatchObject({ ok: true, name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2 });
    if (!r.ok) throw new Error();
    expect(r.path).toBe(path.join(await fs.realpath(proj), 'Recordings', 'Recording 2026-12-13 14.05.09.wav'));
    expect((await fs.readFile(r.path)).length).toBe(44 + 64000);
  });
  it('a chat with no project (folder is the home folder) keeps recordings in Music/YouCoded, never loose in the home folder', async () => {
    const r = await saveRecording({ cwd: home, homeDir: home, wavBase64: wav(), now: () => when });
    if (!r.ok) throw new Error(r.error);
    expect(r.path).toBe(path.join(await fs.realpath(home), 'Music', 'YouCoded', 'Recording 2026-12-13 14.05.09.wav'));
  });
  it('never overwrites: a second recording in the same second gets a number', async () => {
    const a = await saveRecording({ cwd: proj, homeDir: home, wavBase64: wav(), now: () => when });
    const b = await saveRecording({ cwd: proj, homeDir: home, wavBase64: wav(), now: () => when });
    if (!a.ok || !b.ok) throw new Error();
    expect(b.name).toBe('Recording 2026-12-13 14.05.09 (2).wav'); expect(b.path).not.toBe(a.path);
  });
  it('refuses what is not a 16 kHz mono 16-bit WAV, nothing is written', async () => {
    const r = await saveRecording({ cwd: proj, homeDir: home, wavBase64: Buffer.from('not a wav at all, just text '.repeat(5)).toString('base64'), now: () => when });
    expect(r).toEqual({ ok: false, error: 'That is not a recording the app made.' });
    await expect(fs.stat(path.join(proj, 'Recordings'))).rejects.toThrow();
  });
  it('refuses one over the size cap and one that is empty', async () => {
    const big = Buffer.alloc(MAX_RECORDING_BYTES + 2); Buffer.from(slicesToWav([])).copy(big);
    expect(await saveRecording({ cwd: proj, homeDir: home, wavBase64: big.toString('base64'), now: () => when })).toMatchObject({ ok: false });
    expect(await saveRecording({ cwd: proj, homeDir: home, wavBase64: wav(0), now: () => when })).toMatchObject({ ok: false });
  });
  it('says so when the chat has no folder', async () => {
    expect(await saveRecording({ cwd: undefined, homeDir: home, wavBase64: wav(), now: () => when })).toEqual({ ok: false, error: 'This chat is not open on this computer.' });
  });
});
