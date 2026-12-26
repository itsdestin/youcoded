// Phase 2 "done when", through the REAL service on both sides: a chat written on device A is readable on device B within 2 (virtual) seconds, and after B was off for a day.
// Real MeshService x2 (device layer, link, replicator, chat feed) over the in-memory relay with the relay's own limits modelled, on a virtual clock (tests/mesh/service-world.ts).
// The chat files are REAL FORMAT Claude Code transcripts (same field names and line shapes the app reads), synthetic text.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { StoreError } from '../../src/main/mesh/store/errors';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const chatFile = (claudeDir: string, id = SESSION): string => { const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
/** One real-shaped exchange: a user line, a tool use + result, a streamed assistant answer ending the reply. */
const exchange = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`m${n}a`, 'tool_use', 'tool_use', { sessionId: SESSION }), cc.toolResult(), cc.block(`m${n}b`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const appendTo = (file: string, lines: Buffer[]): void => fs.appendFileSync(file, Buffer.concat(lines));

/** What B can read of the chat, as one buffer (null while B lists nothing for it). */
async function copyOnB(dev: { svc: import('../../src/main/mesh/service').MeshService }, chatId = `claude-code:${SESSION}`): Promise<{ bytes: Buffer; lines: number; version: string } | null> {
  const rows = await dev.svc.chats();
  const row = rows.find((r) => r.chatId === chatId);
  if (!row) return null;
  const v = row.versions[0];
  if (!v) return null; // WHY: a chat B has heard of (a control entry) but holds no copy of yet lists no version
  if (v.lines === 0) return { bytes: Buffer.alloc(0), lines: 0, version: v.version };
  return { bytes: Buffer.concat(await dev.svc.chatLines(v.version, 0, v.lines)), lines: v.lines, version: v.version };
}

describe('chats copy between two real services', () => {
  it('a chat written on A is readable, byte for byte, on B within 2 virtual seconds, and keeps up as it grows (a half-written line waits for its newline)', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);

    const file = chatFile(A.claudeDir);
    const first = [...exchange(1), ...exchange(2)];
    fs.writeFileSync(file, Buffer.concat(first));
    const before = fs.statSync(file);
    await A.svc.chatFeedPoke();                            // what the folder watcher does the moment the file is written
    const used = await W.until(async () => (await copyOnB(B))?.lines === first.length, 'B holds the first chat', 2_000);
    const got = (await copyOnB(B))!;
    expect(got.bytes.equals(fs.readFileSync(file))).toBe(true);
    expect(used).toBeLessThanOrEqual(2_000);

    // B's list row has the fields of design 6.5 that exist today
    const row = (await B.svc.chats()).find((r) => r.chatId === `claude-code:${SESSION}`)!;
    expect(row.hostDevice).toBe(A.svc.status().deviceId);
    expect(row.hostDeviceName).toBe('A');
    expect(row.project).toBe('/synthetic/project');
    expect(row.model).toBe('synthetic-model-1');
    expect(row.versions[0].lines).toBe(first.length);
    expect(row.versions[0].mine).toBe(false);

    // the chat grows, and the last line is only half written when A looks
    const more = exchange(3);
    const half = more[2];
    appendTo(file, [more[0], more[1]]); fs.appendFileSync(file, half.subarray(0, 20));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await copyOnB(B))?.lines === first.length + 2, 'B holds the two whole new lines', 2_000);
    expect((await copyOnB(B))!.bytes.equals(Buffer.concat([...first, more[0], more[1]]))).toBe(true); // the torn line is NOT in B's copy
    fs.appendFileSync(file, half.subarray(20)); appendTo(file, [more[3], more[4]]);
    await A.svc.chatFeedPoke();
    await W.until(async () => (await copyOnB(B))?.lines === first.length + 5, 'B holds the finished exchange', 2_000);
    expect((await copyOnB(B))!.bytes.equals(fs.readFileSync(file))).toBe(true);

    // the mesh never wrote to the chat file or made any file beside it (the only changes are the test's own appends)
    expect(fs.readdirSync(path.dirname(file))).toEqual([`${SESSION}.jsonl`]);
    expect(fs.statSync(file).ino).toBe(before.ino);
    // B did not create any chat file in its own chat folder (this phase is read only on the receiving side)
    expect(fs.readdirSync(B.claudeDir)).toEqual([]);
    // the relay never cut either connection (a flood would show here)
    expect(A.carrier.relayStats.closes + B.carrier.relayStats.closes).toBe(0);
    // chat text is never in a log
    expect(W.logs.join('\n')).not.toContain('question 1');
  }, 120_000);

  it('B off for a virtual day while A writes, with both restarted on the way: B returns and holds exactly A\'s file', async () => {
    W = serviceWorld(['A', 'B']);
    let A = await W.boot('A'); let B = await W.boot('B');
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);

    const file = chatFile(A.claudeDir);
    fs.writeFileSync(file, Buffer.concat(exchange(1)));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await copyOnB(B))?.lines === 5, 'B holds the first exchange', 2_000);

    // B goes away (its connection is cut)
    B.carrier.setOnline(false);
    let n = 2;
    for (let hour = 0; hour < 24; hour++) {
      appendTo(file, exchange(n++));
      await A.svc.chatFeedPoke();
      await W.elapse(3_600_000, 600_000);
      if (hour === 8) { await W.stop('A'); appendTo(file, exchange(n++)); A = await W.boot('A'); }   // A restarts, and the chat grew while it was down
      if (hour === 16) { await W.stop('B'); B = await W.boot('B', {}, false); B.carrier.setOnline(false); }       // B restarts while still away
    }
    expect((await copyOnB(B))!.lines).toBe(5); // nothing reached B while it was away (it has what it had)
    await A.svc.chatFeedPoke();

    // B comes back
    B.carrier.setOnline(true);
    const total = fs.readFileSync(file).length;
    const used = await W.until(async () => (await copyOnB(B))?.bytes.length === total, 'B caught up after a day', 120_000, 500);
    expect((await copyOnB(B))!.bytes.equals(fs.readFileSync(file))).toBe(true);
    // the copy on B is the same chain as A's: both devices report the same line count and A's own list shows it as stored here, B's as behind by nothing
    const ra = (await A.svc.chats())[0]; const rb = (await B.svc.chats())[0];
    expect(ra.versions[0].lines).toBe(rb.versions[0].lines);
    expect(rb.behindBy).toBe(0);
    expect(sha((await copyOnB(B))!.bytes)).toBe(sha(fs.readFileSync(file)));
    if (process.env.MESH_REPORT) fs.appendFileSync(process.env.MESH_REPORT, `catch-up after a virtual day: ${used} virtual ms; relay closes A=${A.carrier.relayStats.closes} B=${B.carrier.relayStats.closes}\n`);
    // and a new line written right after is readable within 2 s again
    appendTo(file, exchange(n++)); await A.svc.chatFeedPoke();
    await W.until(async () => (await copyOnB(B))?.bytes.length === fs.readFileSync(file).length, 'B holds a fresh exchange', 2_000);
    // WHY 1_200_000 (was 600_000): the virtual day costs ~105 s of real CPU, so 600 s is ~6x headroom on a quiet machine, but on a starved one (load average 400, measured 2026-12-09) it got under a quarter of a CPU and timed out. The same test passes alone; this is a wall-clock budget, not a hang.
  }, 1_200_000);

  // WHY (the 03:06 full-suite failure: B logged StoreError on its control and chat frames and then did not catch up): a frame whose handler hits a store error
  // is retried a few times and then GIVEN UP (acknowledged, so the relay will not offer it again). That is only safe if the replicator later asks again. This
  // injects the fault directly (B's frame handling throws StoreError for a stretch, then works) instead of hoping for a busy machine, and proves B still ends
  // up holding exactly A's file: a store error at the wrong moment must never leave a chat permanently behind.
  it('B\'s store failing for every frame for a while (frames given up), then working again: B still catches up to exactly A\'s file', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);

    // B's handler fails for everything that is not the roster's own business, until `healed`
    const svc = B.svc as unknown as { onFrame: (f: { group: string; header: { kind: string } }) => Promise<void> };
    const real = svc.onFrame.bind(svc);
    let healed = false; let failures = 0;
    svc.onFrame = async (f) => {
      if (!healed && (f.header.kind.startsWith('rep.') || f.group.startsWith('ctl.') || f.group.startsWith('chat.'))) { failures++; throw new StoreError('disk-full', 'injected'); }
      return real(f);
    };
    const file = chatFile(A.claudeDir);
    fs.writeFileSync(file, Buffer.concat([...exchange(1), ...exchange(2)]));
    await A.svc.chatFeedPoke();
    // long enough for every frame to burn all its tries and be given up
    await W.elapse(120_000, 2_000);
    expect(failures).toBeGreaterThan(3);
    expect(W.logs.some((l) => l.startsWith('B handler-failed') && l.includes('"reason":"disk-full"'))).toBe(true); // the log names WHICH refusal it was
    healed = true;
    appendTo(file, exchange(3)); await A.svc.chatFeedPoke();
    await W.until(async () => (await copyOnB(B))?.bytes.length === fs.readFileSync(file).length, 'B holds all of A\'s file after its store recovered', 300_000, 500);
    expect((await copyOnB(B))!.bytes.equals(fs.readFileSync(file))).toBe(true);
  }, 120_000);
});
