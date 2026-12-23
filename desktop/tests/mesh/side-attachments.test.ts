// Files attached to a message, between two devices with made-up homes: kept when sent, carried like the other side files, found by the path the saved chat names.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat } from '../../src/main/mesh/side-files/sync';
import { attachmentFolder, attachmentName, validKey } from '../../src/main/mesh/side-files/list';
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

const AGY_CHAT = 'antigravity:desk-1';
describe.each([['Claude Code', CC_CHAT, claudeChat], ['native', NATIVE_CHAT, nativeChat], ['Antigravity', AGY_CHAT, (_h: Home) => undefined]])('a file attached in a %s chat', (_name, chat, seed) => {
  it('reaches the other device although the sender\'s temp folder is emptied right after sending', async () => {
    const w = world(chat); const a = home(); seed(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    const sent = made(Buffer.from([1, 2, 3, 4])); const doc = made('notes', 'a doc (1).txt');
    await A.attach(chat, [sent, doc]);
    fs.rmSync(path.dirname(sent), { recursive: true }); fs.rmSync(path.dirname(doc), { recursive: true });
    expect(await B.fetchSideFiles(chat, A_HEX)).toMatchObject({ ok: true });
    expect([...fs.readFileSync((await B.attachment(sent, { chat }))!)]).toEqual([1, 2, 3, 4]);
    expect(path.basename((await B.attachment(doc, { chat }))!)).toBe('a doc (1).txt');
    // the sender itself still finds it, after its temp folder went
    expect(await A.attachment(sent, { chat })).not.toBeNull();
    // never written back where the other computer had it
    expect(fs.existsSync(sent)).toBe(false);
  }, 60_000);
  it('a phone takes it when the chat is opened, not before', async () => {
    const w = world(chat); const a = home(); seed(a); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b, true);
    const sent = made('x'); await A.attach(chat, [sent]);
    await B.sweep();
    expect(await B.attachment(sent, { chat })).toBeNull();
    await B.opened(chat);
    expect(await B.attachment(sent, { chat })).not.toBeNull();
  }, 60_000);
});

describe('what is kept and what may be named', () => {
  it('over the app\'s attachment limit, a folder, or a missing file is not kept, and the rest is', async () => {
    const w = world(CC_CHAT); const A = w.device(A_HEX, home());
    const big = made('', 'big.bin'); fs.truncateSync(big, 25 * 1024 * 1024 + 1); const ok = made('y', 'ok.txt');
    await A.attach(CC_CHAT, [big, path.dirname(ok), '/definitely/not/there', ok]);
    expect([await A.attachment(big, { chat: CC_CHAT }), await A.attachment(ok, { chat: CC_CHAT }) !== null]).toEqual([null, true]);
  }, 30_000);
  it('a path attached again after it changed, or on another computer, is another version; a message gets the one attached then', async () => {
    const w = world(CC_CHAT); const a = home(); const b = home();
    const A = w.device(A_HEX, a); const B = w.device(B_HEX, b);
    const f = made('version 1', 'report.txt');
    await A.attach(CC_CHAT, [f]); const first = Date.now();
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(f, 'version 2'); await A.attach(CC_CHAT, [f]);
    fs.writeFileSync(f, 'B\'s own file of that name'); await B.attach(CC_CHAT, [f]);
    await B.fetchSideFiles(CC_CHAT, A_HEX);
    fs.writeFileSync(f, 'edited since');
    const read = async (at?: number): Promise<string> => fs.readFileSync((await A.attachment(f, { at: at === undefined ? undefined : at - 60_000 }))!, 'utf8');
    expect([await read(first + 10), await read()]).toEqual(['version 1', 'version 2']);
    expect(await B.attachedElsewhere(CC_CHAT)).toHaveLength(2);
    expect(await A.attachedElsewhere(CC_CHAT)).toEqual([]);
  }, 60_000);
  it('any path on either kind of computer makes a plain name, and no key leads out', () => {
    for (const p of ['C:\\Users\\x\\AppData\\Local\\Temp\\up\\a.png', '/tmp/../../etc/passwd', '/x/.env', '/x/trailing. ']) {
      const key = `${attachmentFolder(p)}/abc-01020304-0123456789ab/${attachmentName(p)}`;
      expect([key.split('/').length, validKey('claude-code', key), validKey('native', key)]).toEqual([4, true, true]);
    }
    for (const bad of ['att/0123456789abcdef/x', 'att/0123456789abcdef/abc-01020304-0123456789ab/.x', 'att/0123456789abcdef/../x', 'att/zz/x']) expect(validKey('claude-code', bad), bad).toBe(false);
  });
});
