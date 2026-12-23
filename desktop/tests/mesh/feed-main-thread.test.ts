// The first start copies a person's WHOLE chat history into the mesh store. This must never hold the app's single thread (a window that freezes while it happens is the
// failure this pins). SMALL by default (a generous bound that a regression to whole-batch work blows through); set FEED_MEASURE_MB / FEED_MEASURE_CHATS for the big measurement run.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { JoinWorld } from './join-world';

/**
 * How long this thread's own work ran between two turns of the event loop, the longest and the 99.9th percentile (ms).
 * WHY processor time and not the clock: on a busy computer the clock also counts the moments the machine gave this thread no turn (292 ms
 * measured at load 100, where the code's own blocks are about 25 ms). An older Node has no per-thread figure and keeps the clock.
 */
function watchThread(): () => { longest: number; p999: number } {
  const used = (): number => { const u = process.threadCpuUsage?.(); return u ? (u.user + u.system) / 1000 : performance.now(); };
  const blocks: number[] = []; let last = used();
  const lap = (): void => { const now = used(); blocks.push(now - last); last = now; };
  const t = setInterval(lap, 1);
  return () => { clearInterval(t); lap(); blocks.sort((a, b) => a - b); return { longest: blocks[blocks.length - 1], p999: blocks[Math.floor((blocks.length - 1) * 0.999)] }; };
}

let J: JoinWorld | null = null;
afterEach(async () => { await J?.close(); J = null; });

/** A synthetic chat of about `bytes`: real Claude Code line shapes, different text in every chat, so nothing is shared between chats. */
function chatBytes(seed: number, bytes: number, sid: string): Buffer {
  const parts: Buffer[] = []; let n = 0; let i = 0;
  const filler = (k: number): string => { let s = ''; let x = seed * 7919 + k * 104729 + 1; while (s.length < 1800) { x = (x * 1103515245 + 12345) & 0x7fffffff; s += `w${x.toString(36)} `; } return s; };
  while (n < bytes) {
    for (const b of [cc.user(`q${i} ${filler(i)}`, { sessionId: sid }), cc.block(`a${i} ${filler(i + 1)}`, 'end_turn', 'text', { sessionId: sid }), cc.turnDuration()]) { parts.push(b); n += b.length; }
    i++;
  }
  return Buffer.concat(parts);
}

const MB = Number(process.env.FEED_MEASURE_MB ?? 160); const CHATS = Number(process.env.FEED_MEASURE_CHATS ?? 8);
describe('the first copy of the whole chat history', () => {
  it(`does not hold the main thread (${MB} MB in ${CHATS} chats)`, async () => {
    J = await new JoinWorld().init();
    await J.boot('X', { setOfOne: true });
    const x = J.devs.get('X')!; const X = J.get('X');
    const dir = path.join(x.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const per = Math.floor((MB * 1024 * 1024) / CHATS);
    for (let c = 0; c < CHATS; c++) { const id = `00000000-0000-4000-8000-${String(c).padStart(12, '0')}`; fs.writeFileSync(path.join(dir, `${id}.jsonl`), chatBytes(c, per, id)); }
    const stop = watchThread();
    const t0 = performance.now();
    await X.chatFeedPoke();
    const total = performance.now() - t0;
    const { longest, p999 } = stop();
    if (process.env.FEED_MEASURE_OUT) fs.appendFileSync(process.env.FEED_MEASURE_OUT, `FEED-MEASURE ${MB} MB / ${CHATS} chats: total ${Math.round(total)} ms, longest main-thread block ${longest.toFixed(1)} ms, p99.9 ${p999.toFixed(1)} ms\n`);
    expect((await X.chats()).length).toBe(CHATS);
    // generous bound: a block of this size would be a visible freeze; the target is one or two frames
    // WHY 70 ms and a p99.9 bound: measured here the longest block is about 20-30 ms and p99.9 about 15 ms; whole 8 MiB batches (the old behaviour) held the thread for about 95 ms with files of this size (20 MB each, more than two batches)
    expect(longest).toBeLessThan(Number(process.env.FEED_MAX_BLOCK_MS ?? 70));
    expect(p999).toBeLessThan(Number(process.env.FEED_MAX_P999_MS ?? 45));
  }, 3_600_000);
});
