// The "Uses about ..." figure counts what is stored for old chats only, and is nothing when nothing is stored.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { oldChatsBytes, sideChatDir } from '../../src/main/mesh/old-chats-size';

const NOW = Date.UTC(2026, 11, 23);
const DAY = 86_400_000;
const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const side = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'old-size-')); made.push(d); return d; };
const put = (dir: string, chat: string, rel: string, bytes: number) => {
  const file = path.join(dir, 'files', sideChatDir(chat), rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes));
};

describe('what "Keep specialists’ work from old chats" keeps', () => {
  it('adds up every file of the chats older than 30 days, and no others', async () => {
    const dir = side();
    put(dir, 'claude-code:old', 'sub/a.jsonl', 700);
    put(dir, 'claude-code:old', 'att/x/1/photo.png', 300);
    put(dir, 'claude-code:new', 'sub/b.jsonl', 5000);
    put(dir, 'claude-code:undated', 'plan/p.md', 9000);
    const chats = [{ chat: 'claude-code:old', lastMs: NOW - 31 * DAY }, { chat: 'claude-code:new', lastMs: NOW - 29 * DAY }, { chat: 'claude-code:undated', lastMs: null }];
    expect(await oldChatsBytes(dir, chats, NOW)).toBe(1000);
  });
  it('a file that is a second name of the chat\'s own takes no extra space and is not counted', async () => {
    const dir = side(); const theirs = side();
    put(dir, 'claude-code:old', 'sub/a.jsonl', 700);
    fs.writeFileSync(path.join(theirs, 'own.txt'), Buffer.alloc(400));
    fs.linkSync(path.join(theirs, 'own.txt'), path.join(dir, 'files', sideChatDir('claude-code:old'), 'linked.txt'));
    expect(await oldChatsBytes(dir, [{ chat: 'claude-code:old', lastMs: NOW - 31 * DAY }], NOW)).toBe(700);
  });
  it('is zero with nothing stored', async () => {
    expect(await oldChatsBytes(side(), [{ chat: 'claude-code:old', lastMs: 0 }], NOW)).toBe(0);
  });
});
