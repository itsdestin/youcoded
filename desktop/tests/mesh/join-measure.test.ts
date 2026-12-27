// A MEASUREMENT, not a test: how long a join takes at real chat counts with the app's own timing (30 s re-announcing, its own send limits). Generated chats only.
// Off unless asked: MESH_MEASURE=<chats> MESH_MEASURE_FULL=host|joiner [MESH_MEASURE_MINUTES=20] npx vitest run tests/mesh/join-measure
// `full` is the side that has the chats: the one showing the code, or the one typing it (whose whole group moves).
import fs from 'node:fs';
import inspector from 'node:inspector';
import path from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { JoinWorld, sleep, until } from './join-world';

const N = Number(process.env.MESH_MEASURE ?? 0);
const FULL = process.env.MESH_MEASURE_FULL === 'joiner' ? 'joiner' : 'host';
const MINUTES = Number(process.env.MESH_MEASURE_MINUTES ?? 20);
const BIG_MB = [10, 20, 30];
/** The app's own timing: every test-world shortcut handed back to the service's default. */
const APP = { headsEveryMs: undefined, relayBaseDelayMs: undefined, genTakeoverMs: undefined, removeWaitMs: undefined, relayRetryMs: undefined, feedWatch: undefined, feedScanMs: undefined };

let W: JoinWorld;
afterEach(async () => { await W?.close(); });
const sid = (i: number): string => `0b8f3e52-6c1e-4f0a-9d57-${String(i).padStart(12, '0')}`;
const chatId = (i: number): string => `claude-code:${sid(i)}`;

function generate(claudeDir: string): Map<string, number> {
  const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
  const lines = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    const id = sid(i); const big = BIG_MB[i];
    const parts = [cc.user(`question ${i}`, { sessionId: id })];
    const filler = 'invented filler text '.repeat(190); // about 4 KB a line
    if (big) for (let k = 0; k < big * 256; k++) parts.push(cc.block(`m${i}-${k}`, 'end_turn', 'text', { sessionId: id, pad: filler }));
    else for (let k = 0; k < 4; k++) parts.push(cc.block(`m${i}-${k}`, 'end_turn', 'text', { sessionId: id, pad: filler }));
    parts.push(cc.turnDuration());
    fs.writeFileSync(path.join(d, `${id}.jsonl`), Buffer.concat(parts));
    lines.set(chatId(i), parts.length);
  }
  return lines;
}

// MESH_MEASURE_DEVICES=<n> with MESH_MEASURE=<chats>: a set of n devices, one of them in use (a line every 2 s), and how full each device's send window gets. File pieces share that window.
const DEVICES = Number(process.env.MESH_MEASURE_DEVICES ?? 0);
describe.runIf(N > 0 && DEVICES > 1)('measure the send window', () => {
  it(`${DEVICES} devices, ${N} chats`, async () => {
    const say = (s: string): void => { fs.appendFileSync(process.env.MESH_MEASURE_LOG ?? '/dev/stderr', `[${N} chats ${DEVICES} devices] ${s}\n`); };
    W = await new JoinWorld().init();
    const names = Array.from({ length: DEVICES }, (_, i) => String.fromCharCode(65 + i));
    await W.boot('A', APP); generate(W.devs.get('A')!.claudeDir); await W.makeSet('A');
    const t0 = performance.now();
    for (const n of names.slice(1)) {
      await W.boot(n, APP);
      for (let i = 0; ; i++) { try { await W.pair('A', n); break; } catch (e) { if (i >= 4) throw e; await sleep(5000); } }
      say(`${n} joined at ${((performance.now() - t0) / 1000).toFixed(0)}s`);
    }
    const watch = async (label: string, seconds: number): Promise<void> => {
      const seen = new Map<string, number[]>(names.map((n) => [n, []]));
      for (let s = 0; s < seconds; s++) {
        if (s % 2 === 0) { const i = (s / 2) % Math.min(N, 20); fs.appendFileSync(path.join(W.devs.get('A')!.claudeDir, '-synthetic-project', `${sid(N - 1 - i)}.jsonl`), Buffer.concat([cc.block(`${label}-${s}`, 'end_turn', 'text', { sessionId: sid(N - 1 - i) }), cc.turnDuration()])); }
        for (const n of names) seen.get(n)!.push(W.get(n).sendWindow().messages);
        await sleep(1000);
      }
      const worst = names.map((n) => { const v = seen.get(n)!; return { n, max: Math.max(...v), full: v.filter((x) => x >= 120).length }; });
      say(`${label}: messages per 10 s (most / seconds at 120 or more, of ${seconds}): ${worst.map((w) => `${w.n} ${w.max}/${w.full}`).join(' ')}; load ${fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]}`);
    };
    await watch('just joined', 180);
    await watch('later', 180);
  }, 90 * 60_000);
});

describe.runIf(N > 0 && !(DEVICES > 1))('measure a join', () => {
  it(`${N} chats on the ${FULL}`, async () => {
    const t = (since: number): string => `${((performance.now() - since) / 1000).toFixed(0)}s`;
    const say = (s: string): void => { fs.appendFileSync(process.env.MESH_MEASURE_LOG ?? '/dev/stderr', `[${N} ${FULL}] ${s}\n`); };
    W = await new JoinWorld().init();
    const full = FULL === 'host' ? 'A' : 'B'; const empty = FULL === 'host' ? 'B' : 'A';
    await W.boot(full, APP);
    const want = generate(W.devs.get(full)!.claudeDir);
    await W.boot(empty, APP);
    say('devices started');
    await W.makeSet('A'); say('set A made'); await W.makeSet('B'); say('set B made');
    let t0 = performance.now();
    await W.get(full).chatFeedPoke();
    // WHY caught: while a device is still taking its own chats in, a read can meet a store that is being reopened
    await until(async () => (await W.get(full).chats().catch((e: unknown) => { say(`chats(): ${e instanceof Error ? e.stack : String(e)}`); return []; })).filter((c) => want.has(c.chatId)).length === N, 'the full side has imported its own chats', 3_600_000);
    say(`own import ${t(t0)}; load ${fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]}`);
    await sleep(35_000); // one full announcement round, so the join starts from a quiet device

    // MESH_MEASURE_PROFILE=<file>: a CPU profile of the first minute and a half from the join on
    const profile = process.env.MESH_MEASURE_PROFILE;
    if (profile) {
      const s = new inspector.Session(); s.connect();
      const post = (m: string): Promise<any> => new Promise((res, rej) => s.post(m, (e: Error | null, r?: unknown) => (e ? rej(e) : res(r))));
      await post('Profiler.enable'); await post('Profiler.start');
      setTimeout(() => { void post('Profiler.stop').then((r) => fs.writeFileSync(profile, JSON.stringify(r.profile))); }, 90_000);
    }
    let queue = 0;
    const sampler = setInterval(() => { for (const n of ['A', 'B']) queue = Math.max(queue, W.get(n).outboxFrames()); }, 500);
    // lines typed into three OLD chats at set times after the join: how long until the other side has each
    const typed: Array<{ at: number; chat: number; lines?: number; sent?: number; took?: number; onFull?: number }> = [{ at: 5, chat: 7 }, { at: 60, chat: 11 }, { at: 180, chat: 13 }].filter((x) => x.chat < N);
    const cpu0 = process.cpuUsage(); const ops0 = { ...((W.relay as any)?.ops ?? {}) };
    const spent = (): string => `processor ${(process.cpuUsage(cpu0).user / 1e6 + process.cpuUsage(cpu0).system / 1e6).toFixed(0)}s (both devices), relay messages ${JSON.stringify(Object.fromEntries(Object.entries((W.relay as any)?.ops ?? {}).map(([k, v]) => [k, (v as number) - (ops0[k] ?? 0)])))}`;
    let joinedAt = 0; let lastShort = 0;
    t0 = performance.now();
    for (let i = 0; ; i++) {
      try { await W.pair('A', 'B'); break; }
      catch (e) { say(`pairing attempt ${i + 1} failed: ${e instanceof Error ? e.message : String(e)}; relay ${W.get('A').status().relay}`); if (i >= 4) throw e; await sleep(5000); t0 = performance.now(); }
    }
    say(`joined ${t(t0)}; ${spent()}`); joinedAt = performance.now();
    // a new message: written on the full side the moment the two are one group
    const probe = chatId(N - 1);
    fs.appendFileSync(path.join(W.devs.get(full)!.claudeDir, '-synthetic-project', `${sid(N - 1)}.jsonl`), Buffer.concat([cc.user('new message', { sessionId: sid(N - 1) }), cc.block('new', 'end_turn', 'text', { sessionId: sid(N - 1) }), cc.turnDuration()]));
    const newLines = want.get(probe)! + 3; want.set(probe, newLines);
    await W.get(empty).sendNote('ping');
    let names = ''; let message = ''; let pinged = ''; let all = ''; let last = performance.now();
    const end = performance.now() + MINUTES * 60_000;
    while (performance.now() < end && !(names && message && all && pinged && typed.every((x) => x.took !== undefined))) {
      const rows = await W.get(empty).chats();
      let named = 0; let complete = 0;
      for (const r of rows) {
        const w = want.get(r.chatId); if (w === undefined) continue;
        if (r.title !== null) named++;
        const have = Math.max(0, ...r.versions.map((v) => v.lines));
        if (have >= w) complete++;
        if (r.chatId === probe && have >= newLines && !message) message = t(t0);
      }
      if (performance.now() - joinedAt < 100_000 && performance.now() - lastShort > 5000) { lastShort = performance.now(); say(`t+${t(joinedAt)}: listed ${rows.length} named ${named} complete ${complete}`); }
      for (const x of typed) {
        if (x.sent !== undefined && x.onFull === undefined && (await W.get(full).chats()).some((r) => r.chatId === chatId(x.chat) && r.versions.some((v) => v.lines >= x.lines!))) { x.onFull = (performance.now() - x.sent) / 1000; say(`line typed ${x.at}s after the join was taken in here after ${x.onFull.toFixed(0)}s`); }
        if (x.sent === undefined && performance.now() - joinedAt >= x.at * 1000) {
          fs.appendFileSync(path.join(W.devs.get(full)!.claudeDir, '-synthetic-project', `${sid(x.chat)}.jsonl`), Buffer.concat([cc.block(`typed-${x.chat}`, 'end_turn', 'text', { sessionId: sid(x.chat) }), cc.turnDuration()]));
          x.lines = want.get(chatId(x.chat))! + 2; want.set(chatId(x.chat), x.lines); x.sent = performance.now();
        }
        if (x.sent !== undefined && x.took === undefined && rows.some((r) => r.chatId === chatId(x.chat) && r.versions.some((v) => v.lines >= x.lines!))) { x.took = (performance.now() - x.sent) / 1000; say(`line typed ${x.at}s after the join arrived in ${x.took.toFixed(0)}s`); }
      }
      if (!names && named === N) { names = t(t0); say(`all names ${names}; ${spent()}`); }
      if (!all && complete === N) { all = t(t0); say(`everything ${all}; ${spent()}`); }
      if (!pinged && W.inboxTexts(full).includes('ping')) pinged = t(t0);
      if (performance.now() - last > 30_000) { last = performance.now(); for (const n of ['A', 'B']) say(`${n} counters ${JSON.stringify((W.get(n) as any).rep.counters())}`); say(`at ${t(t0)}: listed ${rows.length}, named ${named}, complete ${complete}, queued ${W.get('A').outboxFrames()}/${W.get('B').outboxFrames()} (most ${queue})`); }
      // settle: the measurement samples once a second
      await sleep(1000);
    }
    clearInterval(sampler);
    // the quiet minutes afterwards: how many messages each device sends in the relay's 10 s window (project files may only use what is left under 120)
    const quiet: Record<string, number[]> = { A: [], B: [] };
    // settle: a measurement window, nothing is waited for
    for (let i = 0; i < 18; i++) { await sleep(10_000); for (const n of ['A', 'B']) quiet[n].push(W.get(n).sendWindow().messages); }
    say(`messages per 10 s afterwards: A ${quiet.A.join(' ')} | B ${quiet.B.join(' ')}`);
    say(`RESULT names ${names || 'not yet'} | new chat line ${message || 'not yet'} | short message back ${pinged || 'not yet'} | everything ${all || 'not yet'} | longest queue ${queue} | gave up after ${t(t0)}; load ${fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]}`);
  }, (MINUTES + 90) * 60_000);
});
