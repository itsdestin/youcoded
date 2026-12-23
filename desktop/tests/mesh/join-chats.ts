// A chat with a name, a tag and a note, made on one device, and the check that other devices have all of it (for the join tests).
import fs from 'node:fs';
import path from 'node:path';
import { tagKey } from '../../src/main/mesh/control/settings';
import { cc } from './support/store/fixtures';
import { until, type JoinWorld } from './join-world';

const sid = (i: number): string => `0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f${String(10 + i)}`;
export const chatOf = (i: number): string => `claude-code:${sid(i)}`;

export async function makeChat(W: JoinWorld, n: string, i: number): Promise<void> {
  const id = sid(i); const chat = chatOf(i);
  const d = path.join(W.devs.get(n)!.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.jsonl`), Buffer.concat([cc.user(`q ${n}`, { sessionId: id }), cc.block('m1', 'end_turn', 'text', { sessionId: id }), cc.turnDuration()]));
  await W.get(n).chatFeedPoke();
  await until(async () => (await W.get(n).chats()).some((c) => c.chatId === chat), `${n} lists its chat`);
  await W.get(n).renameChat(chat, `name from ${n}`);
  await W.get(n).setSetting(chat, 'note', `note from ${n}`);
  await W.get(n).setSetting(tagKey(`tag${i}`), 'label', `tag from ${n}`);
}
/** What of `made` is missing on `devices` (empty: every one lists every chat with its name, lines and note, and every tag). */
export async function missing(W: JoinWorld, devices: string[], made: Array<[string, number]>): Promise<string[]> {
  const out: string[] = [];
  for (const d of devices) {
    const rows = await W.get(d).chats();
    for (const [n, i] of made) {
      const r = rows.find((c) => c.chatId === chatOf(i));
      if (!r) out.push(`${d}: no chat of ${n}`);
      else if (r.title !== `name from ${n}` || !r.versions.some((v) => v.lines > 0)) out.push(`${d}: chat of ${n} is ${r.title}/${r.versions.map((v) => v.lines).join(',')}`);
      if ((await W.get(d).settingsOf(chatOf(i))).note !== `note from ${n}`) out.push(`${d}: no note of ${n}`);
      if ((await W.get(d).settingsOf(tagKey(`tag${i}`))).label !== `tag from ${n}`) out.push(`${d}: no tag of ${n}`);
    }
  }
  return out;
}
export const hasAll = async (W: JoinWorld, devices: string[], made: Array<[string, number]>): Promise<boolean> => (await missing(W, devices, made)).length === 0;
