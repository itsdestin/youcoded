// Files with keys and sign-ins in them, attached to a chat: never kept for other devices, never readable through the copy. And what may be given up to make room.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { isLastingFile, isPrivateAttachment } from '../../src/main/mesh/side-files/list';
import { readArtifactBytes } from '../../src/main/artifacts/read-service';
import { RemoteDownloads } from '../../src/main/remote-download';
import { CC_CHAT, CC_ID, PROJECT, claudeChat, home, clockPasses, type Home } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';

const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });
const H = process.env.HOME!;
const make = (rel: string, text = `SECRET ${rel}`): string => { const f = path.join(H, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
function world() {
  const l = lane(); const chats: SideChat[] = [{ chat: CC_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, dir: string, o: Partial<SideFilesOptions> = {}): SideFiles => {
    const s = new SideFiles({
      dir, roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'x', running: () => false, phone: false, superHost: () => null,
      chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2 }, ...o,
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return s;
  };
  return { l, device };
}
// (where a real computer's copies are: the folder a phone is otherwise refused)
const appData = (name: string): string => path.join(H, '.config', `youcoded-${name}`, 'mesh', 'side');
const copies = (dir: string): string[] => fs.readdirSync(path.join(dir, 'files'), { recursive: true, encoding: 'utf8' }).map((f) => path.join(dir, 'files', f)).filter((f) => fs.statSync(f).isFile());

describe('a private file attached to a message', () => {
  it('is not kept, so a visiting phone can neither read nor download it through the Mesh', async () => {
    const w = world(); const dirA = appData('priv-a'); const dirB = appData('priv-b');
    const A = w.device(A_HEX, home(), dirA); const B = w.device(B_HEX, home(), dirB);
    const files = ['proj/.env', 'proj/.env.local', 'proj/.npmrc', 'proj/.git-credentials', '.aws/credentials', '.kube/config', '.ssh/id_rsa', 'proj/prod.env'].map((r) => make(r));
    const link = path.join(H, 'proj/notes.txt'); fs.rmSync(link, { force: true }); fs.symlinkSync(path.join(H, '.ssh/id_rsa'), link); files.push(link);
    await A.attach(CC_CHAT, files);
    await B.fetchSideFiles(CC_CHAT, A_HEX);
    for (const dir of [dirA, dirB]) expect(copies(dir).filter((f) => fs.statSync(f).size > 0), 'no contents anywhere').toEqual([]);
    for (const f of files) for (const s of [A, B]) expect(await s.attachment(f), f).toBeNull();
    // another computer's home, as a path it sent would name it
    for (const theirs of ['/home/someone/.aws/credentials', '/Users/someone/.kube/config', 'C:\\Users\\someone\\project\\.env']) expect(await isPrivateAttachment(theirs), theirs).toBe(true);
    expect(await isPrivateAttachment('/home/someone/project/notes.txt')).toBe(false);
  }, 60_000);

  it('a copy made before it was refused is removed, and was never readable by name', async () => {
    const w = world(); const dir = appData('old'); const h = home();
    const A = w.device(A_HEX, h, dir);
    const plain = make('proj/safe.txt', 'fine'); await A.attach(CC_CHAT, [plain]);
    // as an earlier build left it: `.env` kept as `_env`
    const good = (await A.attachment(plain))!;
    const old = path.join(path.dirname(path.dirname(path.dirname(good))), '0123456789abcdef', '1-aaaaaaaa-bbbbbbbbbbbb', '_env');
    fs.mkdirSync(path.dirname(old), { recursive: true }); fs.writeFileSync(old, 'SECRET');
    expect(await readArtifactBytes(old, { refusePrivate: true, anyFolder: true })).toMatchObject({ ok: false, error: 'kept-on-computer' });
    const dl = new RemoteDownloads({ isDeviceRevoked: () => false });
    expect(await dl.mint({ absolutePath: old }, { deviceId: 'phone', socketId: 's' })).toMatchObject({ ok: false, error: 'kept-on-computer' });
    expect(await dl.mint({ absolutePath: good }, { deviceId: 'phone', socketId: 's' })).toMatchObject({ ok: true });
    await A.stop(); open.splice(0);
    const again = w.device(A_HEX, h, dir); await again.start();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(good)).toBe(true);
  }, 60_000);
});

describe('making room for attached files', () => {
  it('only a file of the person\'s own in their home counts as lasting', async () => {
    expect(await isLastingFile(make('Documents/a.txt'))).toBe(true);
    const tmp = path.join(os.tmpdir(), 'youcoded-uploads', 'u.png'); fs.mkdirSync(path.dirname(tmp), { recursive: true }); fs.writeFileSync(tmp, 'x');
    for (const f of [tmp, make('.claude/image-cache/1.png'), make('.config/youcoded/image-cache/2.png'), make('Downloads/tmp/3.png'), path.join(H, 'gone.txt')]) expect(await isLastingFile(f), f).toBe(false);
  });
  it('drops old safe copies, of this chat or any other, never the only lasting one, and still keeps the new file while the disk has room', async () => {
    const w = world(); const dir = appData('room'); const OTHER = 'claude-code:99999999-2222-4333-8444-555555555555';
    let free = 100 * 1024 ** 3;
    const A = w.device(A_HEX, home(), dir, { freeBytes: async () => free, lasting: async (f) => f.includes('keepers'), aims: { chat: 1000, all: 250 } });
    const file = (rel: string): string => make(rel, rel.padEnd(100, '.'));
    const only = file('room/pasted.bin'); const kept = file('room/keepers/photo.bin');
    await A.attach(OTHER, [only]); await clockPasses(2); await A.attach(OTHER, [kept]); await clockPasses(2);
    const next = file('room/next.bin'); await A.attach(CC_CHAT, [next]); await clockPasses(2);
    expect(await A.attachment(kept, { chats: [OTHER] }), 'the other chat\'s safe copy made room').toBeNull();
    // nothing safe is left, so the aim is passed
    const more = file('room/more.bin'); await A.attach(CC_CHAT, [more]); await clockPasses(2);
    for (const [f, chat] of [[only, OTHER], [next, CC_CHAT], [more, CC_CHAT]]) expect(await A.attachment(f, { chats: [chat] }), f).not.toBeNull();
    free = 1;
    const full = file('room/full.bin'); await A.attach(CC_CHAT, [full]);
    expect(await A.attachment(full, { chats: [CC_CHAT] })).toBeNull();
  }, 60_000);
});

describe('files from another device and a nearly full disk', () => {
  it('leaves the same room as for its own copies, but brings a tapped file or a move\'s files that fit', async () => {
    const w = world(); const a = home(); claudeChat(a); const b = home();
    const A = w.device(A_HEX, a, appData('near-a'));
    const B = w.device(B_HEX, b, appData('near-b'), { freeBytes: async () => 2 * 1024 ** 3 });
    const sent = make('near/shot.txt', 'a picture'); await A.attach(CC_CHAT, [sent]);
    const result = path.join(b.projects, PROJECT, CC_ID, 'tool-results', 'toolu_01.txt');
    await B.sweep();
    await B.fetchAttached(CC_CHAT);                    // the saved chat opened to be read
    expect(await B.attachment(sent, { chats: [CC_CHAT] }), 'not taken by itself').toBeNull();
    expect(await B.attachment(sent, { chats: [CC_CHAT], at: Date.now(), waitMs: 20_000 }), 'tapped').not.toBeNull();
    expect(await B.fetchSideFiles(CC_CHAT, A_HEX)).toMatchObject({ ok: true });
    expect(fs.existsSync(result)).toBe(true);
  }, 60_000);
});
