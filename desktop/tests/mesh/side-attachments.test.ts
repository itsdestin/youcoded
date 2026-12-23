// Files attached to a message, between two devices with made-up homes: kept when sent, carried like the other side files, found by the path the saved chat names.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat } from '../../src/main/mesh/side-files/sync';
import { attachmentKey, validKey } from '../../src/main/mesh/side-files/list';
import { CC_CHAT, NATIVE_CHAT, claudeChat, nativeChat, home, PROJECT, type Home } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });
function world(chat: string) {
  const l = lane(); const chats: SideChat[] = [{ chat, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const device = (hex: string, h: Home, phone = false): SideFiles => {
    const s = new SideFiles({
      dir: tmp('side-att-'), roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'x', running: () => false, phone, superHost: () => null,
      chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 2 },
    });
    open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return s;
  };
  return { l, chats, device };
}
const made = (bytes: Buffer | string, name = '1798-shot.png'): string => { const f = path.join(tmp('uploads-'), name); fs.writeFileSync(f, bytes); return f; };

describe.each([['Claude Code', CC_CHAT, claudeChat], ['native', NATIVE_CHAT, nativeChat]])('a file attached in a %s chat', (_name, chat, seed) => {
  it('reaches the other device although the sender\'s temp folder is emptied right after sending', async () => {
    const w = world(chat); const a = home(); seed(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    const sent = made(Buffer.from([1, 2, 3, 4])); const doc = made('notes', 'a doc (1).txt');
    await A.attach(chat, [sent, doc]);
    fs.rmSync(path.dirname(sent), { recursive: true }); fs.rmSync(path.dirname(doc), { recursive: true });
    expect(await B.fetchSideFiles(chat, A_HEX)).toMatchObject({ ok: true });
    expect([...fs.readFileSync((await B.attachment(chat, sent))!)]).toEqual([1, 2, 3, 4]);
    expect(path.basename((await B.attachment(chat, doc))!)).toBe('a doc (1).txt');
    // the sender itself still finds it, after its temp folder went
    expect(await A.attachment(chat, sent)).not.toBeNull();
    // never written back where the other computer had it
    expect(fs.existsSync(sent)).toBe(false);
  }, 60_000);
  it('a phone takes it when the chat is opened, not before', async () => {
    const w = world(chat); const a = home(); seed(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b, true);
    const sent = made('x'); await A.attach(chat, [sent]);
    await B.sweep();
    expect(await B.attachment(chat, sent)).toBeNull();
    await B.opened(chat);
    expect(await B.attachment(chat, sent)).not.toBeNull();
  }, 60_000);
});

describe('what is kept and what may be named', () => {
  it('over the app\'s attachment limit, a folder, or a missing file is not kept, and the rest is', async () => {
    const w = world(CC_CHAT); const A = w.device(A_HEX, home());
    const big = made('', 'big.bin'); fs.truncateSync(big, 25 * 1024 * 1024 + 1); const ok = made('y', 'ok.txt');
    await A.attach(CC_CHAT, [big, path.dirname(ok), '/definitely/not/there', ok]);
    expect([await A.attachment(CC_CHAT, big), await A.attachment(CC_CHAT, ok) !== null]).toEqual([null, true]);
  }, 30_000);
  it('a key is a plain name whatever the path, on either kind of computer', () => {
    for (const p of ['C:\\Users\\x\\AppData\\Local\\Temp\\up\\a.png', '/tmp/../../etc/passwd', '/x/.env', '/x/trailing. ']) {
      const key = attachmentKey(p);
      expect([key.split('/').length, validKey('claude-code', key), validKey('native', key)]).toEqual([3, true, true]);
    }
    for (const bad of ['att/../x', 'att/0123456789abcdef/../x', 'att/0123456789abcdef/.x', 'att/zz/x']) expect(validKey('claude-code', bad), bad).toBe(false);
  });
});
