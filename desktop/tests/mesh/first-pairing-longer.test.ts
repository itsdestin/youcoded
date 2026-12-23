// First pairing of two computers that already hold many of the same chats at different lengths (as the old sync left them): the longer copy
// simply is the chat, whichever computer it is on, with no second version. Each is already a set of one, as the app starts it.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, it } from 'vitest';
import { JoinWorld, until } from './join-world';
import { cc } from './support/store/fixtures';

const CHATS = 36;
const idOf = (i: number): string => `aaaaaaaa-6c1e-4f0a-9d57-${String(i).padStart(12, '0')}`;
let W: JoinWorld | null = null;
afterEach(async () => { await W?.close(); W = null; });

it.each([['A', 'B'], ['B', 'A']] as const)('every chat ends as its longer copy alone, when %s shows the code and %s joins', async (host, joiner) => {
  W = await new JoinWorld().init();
  await W.boot('A', { setOfOne: true, headsEveryMs: 5_000 }); await W.boot('B', { setOfOne: true, headsEveryMs: 5_000 });
  const turns = new Map<string, Buffer[]>();
  const longerOn = (i: number): 'A' | 'B' => (i % 2 ? 'B' : 'A');
  for (let i = 0; i < CHATS; i++) {
    const id = idOf(i);
    const one = [cc.user(`question ${i}`, { sessionId: id }), cc.block(`m${i}`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
    const two = [...one, cc.user(`more ${i}`, { sessionId: id }), cc.block(`n${i}`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
    turns.set(id, two);
    for (const d of ['A', 'B']) {
      const dir = path.join(W.devs.get(d)!.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), Buffer.concat(longerOn(i) === d ? two : one));
    }
  }
  await W.get('A').chatFeedPoke(); await W.get('B').chatFeedPoke();
  await W.pair(host, joiner);
  const want = new Map([...turns].map(([id, two]) => [`claude-code:${id}`, two.length]));
  const wrong = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const d of ['A', 'B']) {
      const rows = await W!.get(d).chats();
      for (let i = 0; i < CHATS; i++) {
        const chat = `claude-code:${idOf(i)}`; const r = rows.find((x) => x.chatId === chat);
        const ok = r && r.versions.length === 1 && r.versions[0].lines === want.get(chat) && r.hostDeviceName === longerOn(i);
        if (!ok) out.push(`${d} ${i}: ${r ? `${r.hostDeviceName} ${r.versions.map((v) => v.lines).join('+')}` : 'absent'}`);
      }
    }
    return out;
  };
  await W.get('A').chatFeedPoke(); await W.get('B').chatFeedPoke();
  let last: string[] = [];
  await until(async () => (last = await wrong()).length === 0, 'every chat is its longer copy', 200_000).catch((e) => { throw new Error(`${last.length} wrong: ${last.slice(0, 8).join(' | ')}\n${String(e).slice(0, 200)}`); });
}, 600_000);
