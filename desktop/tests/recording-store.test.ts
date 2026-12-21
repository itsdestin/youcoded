// Recordings (card 267 task 10): main writes the WAV the composer sends, in the chat's project folder, and refuses anything that is not one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { saveRecording, deleteRecording, deleteChatRecordings, recordingsRoot, MAX_RECORDING_BYTES } from '../src/main/media/recording-store';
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

const KEY = 'chat-1111';
const dirOf = async (key = KEY) => path.join(await fs.realpath(home), '.youcoded', 'recordings', key);
const save = (over: Record<string, unknown> = {}) => saveRecording({ chatKey: KEY, homeDir: home, wavBase64: wav(2), now: () => when, ...over } as any);

// Owner, 2026-12-19: recordings live in the app's own folder, hidden from the project, deleted with the chat.
describe('saveRecording', () => {
  it('writes the file into the chat\'s own folder under the app\'s data (not the project) and says its name and length', async () => {
    const r = await save();
    expect(r).toMatchObject({ ok: true, name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2 });
    if (!r.ok) throw new Error();
    expect(r.path).toBe(path.join(await dirOf(), 'Recording 2026-12-13 14.05.09.wav'));
    expect((await fs.readFile(r.path)).length).toBe(44 + 64000);
    await expect(fs.stat(path.join(proj, 'Recordings'))).rejects.toThrow();
    await expect(fs.stat(path.join(home, 'Music'))).rejects.toThrow();
  });
  it('two chats never share a folder', async () => {
    const a = await save(); const b = await save({ chatKey: 'chat-2222' });
    if (!a.ok || !b.ok) throw new Error();
    expect(path.dirname(a.path)).not.toBe(path.dirname(b.path));
  });
  it('never overwrites: a second recording in the same second gets a number', async () => {
    const a = await save(); const b = await save();
    if (!a.ok || !b.ok) throw new Error();
    expect(b.name).toBe('Recording 2026-12-13 14.05.09 (2).wav'); expect(b.path).not.toBe(a.path);
  });
  it('refuses what is not a 16 kHz mono 16-bit WAV, nothing is written', async () => {
    const r = await save({ wavBase64: Buffer.from('not a wav at all, just text '.repeat(5)).toString('base64') });
    expect(r).toEqual({ ok: false, error: 'That is not a recording the app made.' });
    await expect(fs.stat(recordingsRoot(home))).rejects.toThrow();
  });
  it('saves the bytes a computer window sends as they are, under the same checks', async () => {
    const bytes = new Uint8Array(Buffer.from(wav(2), 'base64'));
    const r = await save({ wavBase64: undefined, wav: bytes });
    if (!r.ok) throw new Error();
    expect((await fs.readFile(r.path)).equals(Buffer.from(bytes))).toBe(true);
    expect(await save({ wavBase64: undefined, wav: new Uint8Array(MAX_RECORDING_BYTES + 1) })).toMatchObject({ ok: false });
    expect(await save({ wavBase64: undefined, wav: new Uint8Array(200) })).toMatchObject({ ok: false });
    expect(await save({ wavBase64: undefined })).toMatchObject({ ok: false });
  });
  it('refuses one over the size cap and one that is empty', async () => {
    const big = Buffer.alloc(MAX_RECORDING_BYTES + 2); Buffer.from(slicesToWav([])).copy(big);
    expect(await save({ wavBase64: big.toString('base64') })).toMatchObject({ ok: false });
    expect(await save({ wavBase64: wav(0) })).toMatchObject({ ok: false });
  });
  it('says so when the chat is not known', async () => {
    expect(await save({ chatKey: undefined })).toEqual({ ok: false, error: 'This chat is not open on this computer.' });
  });
  it('refuses a chat key that could point outside the folder', async () => {
    for (const k of ['..', '.', 'a/b', 'a\\b', '../x', '', 'abc.', 'abc..']) expect((await save({ chatKey: k })).ok).toBe(false);
    expect(await fs.readdir(home)).toEqual([]);
  });
});

// Review 2026-12-13, item 9: a folder that is a link to somewhere else must not become a way to write outside the app's folder.
describe('the chat\'s recordings folder', () => {
  it('is refused when it is a link', async () => {
    const elsewhere = path.join(root, 'elsewhere'); await fs.mkdir(elsewhere);
    await fs.mkdir(recordingsRoot(home), { recursive: true });
    await fs.symlink(elsewhere, path.join(recordingsRoot(home), KEY));
    expect((await save()).ok).toBe(false);
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });
});

// Item 14: a recording taken out of the message box before sending is removed again, but only a file the recorder itself named, in this chat's folder.
describe('deleteRecording', () => {
  it('removes a recording the app made in this chat\'s folder', async () => {
    const r = await save();
    if (!r.ok) throw new Error();
    expect(await deleteRecording({ chatKeys: [KEY], homeDir: home, filePath: r.path })).toEqual({ ok: true });
    await expect(fs.stat(r.path)).rejects.toThrow();
  });
  it('refuses another chat\'s recording', async () => {
    const r = await save({ chatKey: 'chat-2222' });
    if (!r.ok) throw new Error();
    expect((await deleteRecording({ chatKeys: [KEY], homeDir: home, filePath: r.path })).ok).toBe(false);
    expect((await fs.stat(r.path)).isFile()).toBe(true);
  });
  it('refuses anything else: another file, another folder, a link, a name the recorder never makes', async () => {
    const d = await dirOf(); await fs.mkdir(d, { recursive: true });
    const mine = path.join(d, 'notes.wav'); await fs.writeFile(mine, 'x');
    expect((await deleteRecording({ chatKeys: [KEY], homeDir: home, filePath: mine })).ok).toBe(false);
    const outside = path.join(root, 'Recording 2026-12-13 14.05.09.wav'); await fs.writeFile(outside, 'x');
    expect((await deleteRecording({ chatKeys: [KEY], homeDir: home, filePath: outside })).ok).toBe(false);
    const target = path.join(root, 'precious.txt'); await fs.writeFile(target, 'x');
    const link = path.join(d, 'Recording 2026-12-13 14.05.09.wav'); await fs.symlink(target, link);
    expect((await deleteRecording({ chatKeys: [KEY], homeDir: home, filePath: link })).ok).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe('x');
    expect((await deleteRecording({ chatKeys: [], homeDir: home, filePath: link })).ok).toBe(false);
  });
  // Review 2026-12-19: a Claude Code chat recorded before its conversation id was known has a folder named for the session; later ones use the conversation id.
  it('removes a recording from the folder it is really in, as long as that folder is one of this chat\'s keys (early session-id folder, then the conversation id)', async () => {
    const early = await save({ chatKey: 'session-aaaa' });
    const later = await save({ chatKey: 'claude-bbbb' });
    if (!early.ok || !later.ok) throw new Error();
    // the live key is now the conversation id; the early file must still be removable
    expect(await deleteRecording({ chatKeys: ['claude-bbbb', 'session-aaaa'], homeDir: home, filePath: early.path })).toEqual({ ok: true });
    expect(await deleteRecording({ chatKeys: ['claude-bbbb', 'session-aaaa'], homeDir: home, filePath: later.path })).toEqual({ ok: true });
    const other = await save({ chatKey: 'chat-9999' });
    if (!other.ok) throw new Error();
    expect((await deleteRecording({ chatKeys: ['claude-bbbb', 'session-aaaa'], homeDir: home, filePath: other.path })).ok).toBe(false);
  });
  it('leaves a recording an older version saved in a project\'s Recordings folder alone', async () => {
    await fs.mkdir(path.join(proj, 'Recordings'));
    const old = path.join(proj, 'Recordings', 'Recording 2026-12-13 14.05.09.wav'); await fs.writeFile(old, 'x');
    expect((await deleteRecording({ chatKeys: [KEY], homeDir: home, filePath: old })).ok).toBe(false);
    expect((await fs.stat(old)).isFile()).toBe(true);
  });
});

// "Deleted with the chat": the one call a chat-delete makes. Only that chat's own folder goes.
describe('deleteChatRecordings', () => {
  it('removes that chat\'s folder and nothing else', async () => {
    const a = await save(); const b = await save({ chatKey: 'chat-2222' });
    if (!a.ok || !b.ok) throw new Error();
    await fs.mkdir(path.join(proj, 'Recordings')); await fs.writeFile(path.join(proj, 'Recordings', 'keep.wav'), 'x');
    expect(await deleteChatRecordings({ chatKeys: [KEY], homeDir: home })).toEqual({ ok: true });
    await expect(fs.stat(path.dirname(a.path))).rejects.toThrow();
    expect((await fs.stat(b.path)).isFile()).toBe(true);
    expect((await fs.stat(path.join(proj, 'Recordings', 'keep.wav'))).isFile()).toBe(true);
  });
  it('removes every folder the chat used (its early session-id folder and its conversation-id folder)', async () => {
    const a = await save({ chatKey: 'session-aaaa' }); const b = await save({ chatKey: 'claude-bbbb' });
    if (!a.ok || !b.ok) throw new Error();
    expect(await deleteChatRecordings({ chatKeys: ['claude-bbbb', 'session-aaaa', undefined], homeDir: home })).toEqual({ ok: true });
    await expect(fs.stat(path.dirname(a.path))).rejects.toThrow();
    await expect(fs.stat(path.dirname(b.path))).rejects.toThrow();
  });
  it('is fine when the chat never recorded anything, and refuses a key that is not a plain name or a link', async () => {
    expect(await deleteChatRecordings({ chatKeys: [KEY], homeDir: home })).toEqual({ ok: true });
    expect((await deleteChatRecordings({ chatKeys: ['..'], homeDir: home })).ok).toBe(false);
    const elsewhere = path.join(root, 'elsewhere'); await fs.mkdir(elsewhere); await fs.writeFile(path.join(elsewhere, 'x'), 'x');
    await fs.mkdir(recordingsRoot(home), { recursive: true });
    await fs.symlink(elsewhere, path.join(recordingsRoot(home), KEY));
    expect((await deleteChatRecordings({ chatKeys: [KEY], homeDir: home })).ok).toBe(false);
    expect(await fs.readFile(path.join(elsewhere, 'x'), 'utf8')).toBe('x');
  });
});
