// First pairing of two computers that already hold many of the same chats at different lengths (as the old sync left them): the longer copy
// simply is the chat, whichever computer it is on, with no second version.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, it } from 'vitest';
import { serviceWorld } from './service-world';
import { cc } from './support/store/fixtures';

const CHATS = 36;
const idOf = (i: number): string => `aaaaaaaa-6c1e-4f0a-9d57-${String(i).padStart(12, '0')}`;
let W: ReturnType<typeof serviceWorld> | null = null;
afterEach(async () => { await W?.stopAll(); W = null; });

it.each([['A', 'B'], ['B', 'A']] as const)('every chat ends as its longer copy alone, when %s shows the code and %s joins', async (host, joiner) => {
  W = serviceWorld(['A', 'B']);
  await W.boot('A'); await W.boot('B');
  const turns = new Map<string, Buffer[]>();
  const longerOn = (i: number): 'A' | 'B' => (i % 2 ? 'B' : 'A');
  for (let i = 0; i < CHATS; i++) {
    const id = idOf(i);
    const one = [cc.user(`question ${i}`, { sessionId: id }), cc.block(`m${i}`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
    const two = [...one, cc.user(`more ${i}`, { sessionId: id }), cc.block(`n${i}`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
    turns.set(id, two);
    for (const d of ['A', 'B']) {
      const dir = path.join(W.devs[d].claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), Buffer.concat(longerOn(i) === d ? two : one));
    }
  }
  await W.devs[host].svc.createSet();
  await W.pair(host, joiner);
  const want = new Map([...turns].map(([id, two]) => [`claude-code:${id}`, two.length]));
  const wrong = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const d of ['A', 'B']) {
      const rows = await W!.devs[d].svc.chats();
      for (let i = 0; i < CHATS; i++) {
        const chat = `claude-code:${idOf(i)}`; const r = rows.find((x) => x.chatId === chat);
        const ok = r && r.versions.length === 1 && r.versions[0].lines === want.get(chat) && r.hostDeviceName === longerOn(i);
        if (!ok) out.push(`${d} ${i}: ${r ? `${r.hostDeviceName} ${r.versions.map((v) => v.lines).join('+')}` : 'absent'}`);
      }
    }
    return out;
  };
  await W.devs.A.svc.chatFeedPoke(); await W.devs.B.svc.chatFeedPoke();
  let last: string[] = [];
  await W.until(async () => (last = await wrong()).length === 0, 'every chat is its longer copy', 600_000, 1_000).catch((e) => { throw new Error(`${last.length} wrong: ${last.slice(0, 8).join(' | ')}\n${String(e).slice(0, 200)}`); });
}, 600_000);
