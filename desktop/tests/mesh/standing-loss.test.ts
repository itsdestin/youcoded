// Messages get lost (the server says stored and drops it; a live one never arrives), and the summaries are sent only rarely (standing.ts): whatever
// was lost still gets there, within the safety time. Real services, real rhythm, random loss from a seed.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld, type SDev } from './service-world';
import { SAFETY_MS } from '../../src/main/mesh/standing';
import { tagKey } from '../../src/main/mesh/control/settings';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '7b1d4c92-3e5a-4f60-8a19-5d2c7e9b1f33';
const CHAT = `claude-code:${SESSION}`;
const SEEDS = Number(process.env.MESH_LOSS_SEEDS ?? 4);
const rng = (seed: number): (() => number) => () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };

describe('lost messages are made good with the slow rhythm', () => {
  it('a quiet hour with two devices on: a handful of messages each, not hundreds', async () => {
    W = serviceWorld(['A', 'B'], { headsEveryMs: SAFETY_MS });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 3 * SAFETY_MS, 1_000);
    await W.during(A.svc.setSetting(tagKey('t1'), 'label', 'one'), 'something to hold', 60_000);
    await W.elapse(30 * 60_000, 5_000);
    const count = (): number => A.carrier.passed + B.carrier.passed + [...W.hub.groups.values()].reduce((n, g) => n + g.length, 0);
    const before = count();
    await W.elapse(60 * 60_000, 5_000);
    const hour = count() - before;
    process.stdout.write(`quiet hour, both devices together: ${hour} messages\n`);
    expect(hour).toBeLessThan(80);
  }, 900_000);

  it(`chats, chat marks and tags converge after random loss (${SEEDS} rounds)`, async () => {
    W = serviceWorld(['A', 'B'], { headsEveryMs: SAFETY_MS });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 3 * SAFETY_MS, 1_000);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    const said: string[] = [];
    const say = async (n: number): Promise<void> => {
      fs.appendFileSync(file, Buffer.concat([cc.user(`q${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
      said.push(`q${n}`); await W.during(A.svc.chatFeedPoke(), 'the chat is read', 60_000);
    };
    const textOf = async (d: SDev): Promise<string> => {
      const v = (await d.svc.chats()).find((r) => r.chatId === CHAT)?.mainVersion; if (!v) return '';
      const head = (await d.svc.repHeads()).find((h) => h.version === v); if (!head) return '';
      return (await d.svc.chatLines(v, 0, head.lines)).map((l) => l.toString('utf8')).join('\n');
    };
    await say(0);
    await W.until(async () => (await textOf(B)).includes('q0'), 'the chat starts', 3 * SAFETY_MS, 1_000);

    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed * 7919); const share = 0.3 + r() * 0.7;   // (up to everything lost)
      const lose = (): 'drop' | 'deliver' => (r() < share ? 'drop' : 'deliver');
      for (const d of [A, B]) d.carrier.passFilter = lose;
      W.hub.holdFilter = () => (r() < share ? 'drop' : 'store');
      const label = `label ${seed}`; const mine = `from B ${seed}`;
      await say(seed);
      await W.during(A.svc.setSetting(tagKey('t1'), 'label', label), 'a tag on A', 60_000);
      await W.during(B.svc.setSetting(tagKey('t2'), 'label', mine), 'a tag on B', 60_000);
      await W.during(A.svc.flagChat(CHAT, 'complete', seed % 2 === 1), 'a mark', 60_000);
      await W.elapse(20_000, 1_000);                               // the pushes and the first gathered summaries, lost or not
      for (const d of [A, B]) d.carrier.passFilter = null;
      W.hub.holdFilter = null;
      const used = await W.until(async () =>
        (await textOf(B)) === (await textOf(A)) && (await textOf(B)).includes(`q${seed}`)
        && (await B.svc.settingsOf(tagKey('t1'))).label === label && (await A.svc.settingsOf(tagKey('t2'))).label === mine
        && !!(await B.svc.flagsOf(CHAT)).complete === (seed % 2 === 1),
      `seed ${seed} (${Math.round(share * 100)}% lost): all of it arrives`, SAFETY_MS + 3 * 60_000, 5_000);
      process.stdout.write(`loss seed ${seed} ${Math.round(share * 100)}% closed in ${Math.round(used / 1000)}s\n`);
    }
  }, 1_800_000);
});
