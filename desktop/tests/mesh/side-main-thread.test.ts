// Fetching a chat's side files must not freeze the app (it has one thread). SMALL by default; set SIDE_MEASURE_MB / SIDE_MEASURE_FILES for a bigger measurement run.
// Both ends run on this one thread here, so the figure is worse than either device alone.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SideFiles, type SideFilesOptions } from '../../src/main/mesh/side-files/sync';
import { CC_CHAT, CC_ID, PROJECT, claudeChat, home, put, type Home } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const MB = Number(process.env.SIDE_MEASURE_MB ?? 48); const FILES = Number(process.env.SIDE_MEASURE_FILES ?? 200);
const open: SideFiles[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.stop())); });

describe('a large fetch', () => {
  it(`does not hold the main thread (${MB} MB in ${FILES} files)`, async () => {
    const l = lane(); const a = home(); claudeChat(a); const b = home();
    const each = Math.floor((MB * 1024 * 1024) / FILES);
    for (let i = 0; i < FILES; i++) put(a.projects, `${PROJECT}/${CC_ID}/tool-results/r${i}.txt`, Buffer.alloc(each, i % 251));
    const device = (hex: string, h: Home): SideFiles => {
      const o: SideFilesOptions = { dir: tmp('side-perf-'), roots: h.roots, self: hex, link: l.link(hex), isMember: () => true, online: () => true, nameOf: () => 'x', phone: false, superHost: () => null, running: () => false, chats: async () => [{ chat: CC_CHAT, host: A_HEX, stamp: '1', lastUsedMs: Date.now() }], fileFor: async () => null, folderFor: async () => PROJECT };
      const s = new SideFiles(o); open.push(s); l.ends.set(hex, (f) => s.onFrame(f)); return s;
    };
    device(A_HEX, a); const B = device(B_HEX, b);
    // WHY turns and not milliseconds: a busy computer is slow without the app being frozen. Every turn of the thread is looked at: how many files appeared since the last one?
    let worst = 0; let had = 0; let watching = true;
    const count = (dir: string): number => { try { return fs.readdirSync(dir).filter((n) => !n.startsWith('.')).length; } catch { return 0; } };
    const placed = path.join(b.projects, PROJECT, CC_ID, 'tool-results');
    const look = (): void => { const now = count(placed); worst = Math.max(worst, now - had); had = now; if (watching) setImmediate(look); };
    setImmediate(look);
    const t0 = performance.now();
    const r = await B.fetchSideFiles(CC_CHAT, A_HEX);
    const took = performance.now() - t0; watching = false;
    expect(r).toMatchObject({ ok: true });
    expect(had).toBeGreaterThanOrEqual(FILES);
    expect(worst, 'files put in place without the thread getting a turn').toBeLessThan(5);
    const t1 = performance.now(); await B.fetchSideFiles(CC_CHAT, A_HEX); const again = performance.now() - t1;
    const line = `SIDE-MEASURE ${MB} MB / ${FILES} files: ${Math.round(took)} ms (${(MB / (took / 1000)).toFixed(0)} MB/s), asked again ${Math.round(again)} ms`;
    if (process.env.SIDE_MEASURE_OUT) fs.appendFileSync(process.env.SIDE_MEASURE_OUT, `${line}\n`);
  }, 600_000);
});
