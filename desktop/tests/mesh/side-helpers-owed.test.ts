// Helpers' work must not be lost by a move: what had not arrived when the chat was handed over keeps coming, and is put under the chat that now runs here.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideChat } from '../../src/main/mesh/side-files/sync';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put, type Home } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });
const C_HEX = 'cc'.repeat(16);

/** The chat ran on A; `takenBy` says it is now another computer's, where its program runs. */
function world(kind: { chat: string; make: (h: Home) => void }) {
  const l = lane();
  const chats: SideChat[] = [{ chat: kind.chat, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }];
  const running = new Set<string>();
  const landed: string[] = [];
  const dirs = new Map<string, string>(); const homes = new Map<string, Home>();
  const device = (hex: string): { side: SideFiles; home: Home } => {
    const h = homes.get(hex) ?? homes.set(hex, home()).get(hex)!;
    const dir = dirs.get(hex) ?? dirs.set(hex, tmp('owed-')).get(hex)!;
    const side = new SideFiles({
      dir, roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: (d) => !l.off.has(d), nameOf: () => 'Desktop',
      phone: false, superHost: () => null, running: () => running.has(hex), landed: (_c, keys) => { landed.push(...keys); }, chats: async () => chats, fileFor: async () => null, folderFor: async () => PROJECT, pauseMs: 0, client: { askWaitMs: 100, askTries: 3, pieceWaitMs: 100, pieceTries: 3 },
    });
    open.push(side); l.ends.set(hex, (f) => side.onFrame(f)); return { side, home: h };
  };
  const A = device(A_HEX); kind.make(A.home);
  const takenBy = (hex: string): void => { const c = chats[0]; chats[0] = { ...c, host: hex, before: [...(c.before ?? []), c.host!], stamp: `${c.stamp}+` }; running.add(hex); };
  const old = (): void => { chats[0] = { ...chats[0], lastUsedMs: Date.now() - 40 * 86_400_000 }; };
  return { l, device, A, takenBy, landed, old };
}

const KINDS = [
  { name: 'Claude Code', chat: CC_CHAT, make: claudeChat, first: `${PROJECT}/${CC_ID}/subagents/agent-a1.jsonl`, second: `${PROJECT}/${CC_ID}/subagents/workflows/wf_1/agent-b2.jsonl` },
  { name: 'built-in', chat: NATIVE_CHAT, make: nativeChat, first: `${PROJECT}/child-1.jsonl`, second: `${PROJECT}/grandchild.jsonl` },
];
const rootOf = (k: (typeof KINDS)[number], h: Home): string => (k.chat === CC_CHAT ? h.projects : h.sessions);
const text = (f: string): string | null => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

describe.each(KINDS)("$name: helpers' work owed after a move", (k) => {
  const at = (h: Home, rel: string): string => path.join(rootOf(k, h), rel);

  it('arrives under the running chat once the old computer is back, after this app restarted too', async () => {
    const w = world(k); let B = w.device(B_HEX);
    w.takenBy(B_HEX); w.l.off.add(A_HEX);
    expect((await B.side.fetchSideFiles(k.chat, A_HEX)).ok).toBe(false);
    await B.side.stop();
    B = w.device(B_HEX);                                    // started again: only the disk says what is owed
    w.l.off.delete(A_HEX);
    await B.side.sweep();
    expect(text(at(B.home, k.first))).toBe(text(at(w.A.home, k.first)));
    expect(text(at(B.home, k.second))).toBe(text(at(w.A.home, k.second)));
    // a screen already showing the chat is told which helpers have arrived
    expect(w.landed).toContain(k.chat === CC_CHAT ? 'side/subagents/agent-a1.jsonl' : 'helper/child-1.jsonl');
  }, 60_000);

  it('is written down with the hand-over itself: quitting before any fetch loses nothing, however long the chat had been idle', async () => {
    const w = world(k); let B = w.device(B_HEX);
    w.takenBy(B_HEX);
    await B.side.owe(k.chat, A_HEX);
    await B.side.stop();
    B = w.device(B_HEX);
    w.old();
    await B.side.sweep();
    expect(text(at(B.home, k.first))).toBe(text(at(w.A.home, k.first)));
  }, 60_000);

  it('completes a half-present copy from earlier, and never replaces one the running chat has written to', async () => {
    const w = world(k); const B = w.device(B_HEX);
    await B.side.sweep(); await B.side.placeHere(k.chat);   // an earlier copy
    fs.appendFileSync(at(w.A.home, k.first), '{"more":"from A"}\n');
    fs.appendFileSync(at(w.A.home, k.second), '{"more":"from A"}\n');
    w.takenBy(B_HEX);
    fs.appendFileSync(at(B.home, k.second), '{"more":"written here"}\n');
    const mine = text(at(B.home, k.second));
    await B.side.sweep();
    expect(text(at(B.home, k.first))).toBe(text(at(w.A.home, k.first)));
    expect(text(at(B.home, k.second))).toBe(mine);
  }, 60_000);

  it('a further move passes what is owed to the new computer', async () => {
    const w = world(k); const B = w.device(B_HEX); const C = w.device(C_HEX);
    w.takenBy(B_HEX); w.l.off.add(A_HEX);
    await B.side.fetchSideFiles(k.chat, A_HEX);
    w.takenBy(C_HEX);
    await C.side.fetchSideFiles(k.chat, B_HEX);             // B has nothing to give
    w.l.off.delete(A_HEX);
    await C.side.sweep();
    expect(text(at(C.home, k.first))).toBe(text(at(w.A.home, k.first)));
  }, 60_000);

  it('comes before everything else, and is in place as soon as it has come', async () => {
    const w = world(k); const B = w.device(B_HEX);
    put(rootOf(k, w.A.home), k.chat === CC_CHAT ? `${PROJECT}/${CC_ID}/tool-results/large.txt` : `${PROJECT}/parent-1.shells.json`, k.chat === CC_CHAT ? 'x'.repeat(300_000) : `{"v":1,"runs":[],"pad":"${'x'.repeat(300_000)}"}`);
    w.takenBy(B_HEX);
    const large = at(B.home, k.chat === CC_CHAT ? `${PROJECT}/${CC_ID}/tool-results/large.txt` : `${PROJECT}/parent-1.shells.json`);
    // was there a moment with the helper in place and the large file still to come?
    let early = false;
    await B.side.fetchSideFiles(k.chat, A_HEX, { onProgress: () => { early ||= text(at(B.home, k.first)) !== null && text(large) === null; } });
    expect(early).toBe(true);
    expect(text(large)).not.toBeNull();
  }, 60_000);
});
