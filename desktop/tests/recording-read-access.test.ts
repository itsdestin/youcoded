// Recordings (card 267 task 10, owner 2026-12-19): a recording lives in the app's own per-chat folder, outside every project, so the sent card must still be able to
// read it back (after a restart, on the computer and on a paired phone within its caps) — and that must not become a way to read other files in the app's folder.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { slicesToWav } from '../src/renderer/recording/wav';

let root: string; let oldHome: string | undefined; let oldProfile: string | undefined;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rec-read-'));
  oldHome = process.env.HOME; process.env.HOME = root; // os.homedir() reads HOME on Linux/macOS
  oldProfile = process.env.USERPROFILE; process.env.USERPROFILE = root; // and USERPROFILE on Windows
});
afterEach(async () => { process.env.HOME = oldHome; if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile; await fs.rm(root, { recursive: true, force: true }); });
const wavBytes = () => Buffer.from(slicesToWav([new Int16Array(1600).fill(300).buffer as ArrayBuffer]));
const NAME = 'Recording 2026-12-13 14.05.09.wav';
async function put(rel: string, bytes: Buffer | string = wavBytes()) {
  const f = path.join(root, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, bytes); return f;
}

describe('reading a recording back from the app\'s own folder', () => {
  it('reads one of the recorder\'s own files in a chat folder, on the computer and for a phone within its cap', async () => {
    const { readArtifactBytes } = await import('../src/main/artifacts/read-service');
    const f = await put(`.youcoded/recordings/chat-1/${NAME}`);
    const r: any = await readArtifactBytes(f);
    expect(r.ok).toBe(true);
    expect(Buffer.from(r.base64, 'base64').equals(wavBytes())).toBe(true);
    expect(((await readArtifactBytes(f, { maxBytes: 1_000_000, refusePrivate: true })) as any).ok).toBe(true);
    expect(((await readArtifactBytes(f, { maxBytes: 100, refusePrivate: true })) as any).ok).toBe(false); // the phone's ceiling still applies
  });
  it('refuses everything else in the app\'s folder: other names, other file types, files outside a chat folder, and links that lead out', async () => {
    const { readArtifactBytes } = await import('../src/main/artifacts/read-service');
    for (const rel of ['.youcoded/recordings/chat-1/notes.txt', '.youcoded/recordings/chat-1/Recording 2026-12-13 14.05.09.mp3', `.youcoded/recordings/${NAME}`, `.youcoded/other/chat-1/${NAME}`, '.youcoded/media-spend.json']) {
      const f = await put(rel, 'secret');
      expect(((await readArtifactBytes(f)) as any).ok, rel).toBe(false);
    }
    const secret = await put('secret.wav', wavBytes());
    await fs.mkdir(path.join(root, '.youcoded/recordings/chat-2'), { recursive: true });
    const link = path.join(root, `.youcoded/recordings/chat-2/${NAME}`);
    await fs.symlink(secret, link);
    expect(((await readArtifactBytes(link)) as any).ok).toBe(false);
  });
  // Review 2026-12-19: ~/.youcoded may itself be a link (a home on another disk).
  it('still reads when ~/.youcoded is a link to another place', async () => {
    const { readArtifactBytes } = await import('../src/main/artifacts/read-service');
    const real = path.join(root, 'elsewhere', 'ycd');
    await put(`elsewhere/ycd/recordings/chat-1/${NAME}`);
    await fs.symlink(real, path.join(root, '.youcoded'));
    expect(((await readArtifactBytes(path.join(root, '.youcoded/recordings/chat-1', NAME))) as any).ok).toBe(true);
  });
});

// A phone may only read a recording whose chat it can see (an open session of that chat).
describe('a phone reading a recording', () => {
  it('is allowed only when the recording\'s chat has an open session the phone can see', async () => {
    const { refuseUnseenRecording } = await import('../src/main/ipc/file-gates');
    const f = await put(`.youcoded/recordings/chat-1/${NAME}`);
    const ctx = (live: string[]) => ({ remote: { sessionCwd: (id: string) => (live.includes(id) ? '/p' : undefined) } }) as any;
    const sessionsOf = (k: string) => (k === 'chat-1' ? ['s1'] : []);
    expect(await refuseUnseenRecording(f, ctx(['s1']), sessionsOf)).toBeNull();
    expect(await refuseUnseenRecording(f, ctx(['s2']), sessionsOf)).toMatchObject({ ok: false });
    expect(await refuseUnseenRecording(f, ctx(['chat-1']), () => [])).toBeNull(); // a key that is itself a session id
    // anything that is not a recording is none of this gate's business
    expect(await refuseUnseenRecording(await put('x/notes.txt', 'x'), ctx([]), sessionsOf)).toBeNull();
  });
});
