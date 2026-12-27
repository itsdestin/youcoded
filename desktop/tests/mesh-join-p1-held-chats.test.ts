// The daily Drive / iCloud backup and the GitHub backup copy the Personal folder, so every chat this device holds has to
// be a file there, also a chat that only ever ran on another device.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyHeldChats } from '../src/main/sync-spaces/held-chats';

let root = '';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-held-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const row = (chatId: string, lines: string[], extra: object = {}) => ({
  chatId, runtime: chatId.split(':')[0], project: '/home/a/Recipes', deleted: false, mainVersion: `v-${chatId}`,
  versions: [{ version: `v-${chatId}`, lines: lines.length, bytes: Buffer.byteLength(lines.join('')) }], ...extra,
});
function held(rows: Array<ReturnType<typeof row>>, text: Record<string, string[]>) {
  return {
    chats: async () => rows as never,
    chatLines: async (v: string, from: number, to: number) => text[v.slice(2)].slice(from, to).map((l) => Buffer.from(l)),
  };
}
const file = (rel: string) => path.join(root, rel);

describe('chats held only by the Mesh reach the backed-up folder', () => {
  it('writes each one where the backup and the restore look, and grows it later', async () => {
    const lines = ['{"a":1}\n', '{"a":2}\n'];
    await copyHeldChats(held([row('claude-code:one', lines), row('native:two', lines, { project: null })], { 'claude-code:one': lines, 'native:two': lines }), root);
    expect(fs.readFileSync(file('claude/transcripts/Recipes/one.jsonl'), 'utf8')).toBe(lines.join(''));
    expect(fs.readFileSync(file('native/transcripts/chats/two.jsonl'), 'utf8')).toBe(lines.join(''));
    const more = [...lines, '{"a":3}\n'];
    await copyHeldChats(held([row('claude-code:one', more)], { 'claude-code:one': more }), root);
    expect(fs.readFileSync(file('claude/transcripts/Recipes/one.jsonl'), 'utf8')).toBe(more.join(''));
  });

  it('leaves a copy that already has as much or more, wherever its project folder is', async () => {
    fs.mkdirSync(file('claude/transcripts/elsewhere'), { recursive: true });
    fs.writeFileSync(file('claude/transcripts/elsewhere/one.jsonl'), '{"a":1}\n{"a":2}\n{"a":3}\n');
    const lines = ['{"a":1}\n'];
    await copyHeldChats(held([row('claude-code:one', lines)], { 'claude-code:one': lines }), root);
    expect(fs.existsSync(file('claude/transcripts/Recipes/one.jsonl'))).toBe(false);
  });

  it('skips deleted chats, kinds that stay on their computer, and names that would leave the folder', async () => {
    const lines = ['{"a":1}\n'];
    await copyHeldChats(held([
      row('claude-code:gone', lines, { deleted: true }), row('antigravity:agy', lines), row('claude-code:../../x', lines),
      row('claude-code:ok', lines, { project: '/home/a/..' }),
    ], { 'claude-code:gone': lines, 'antigravity:agy': lines, 'claude-code:../../x': lines, 'claude-code:ok': lines }), root);
    const found: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : found.push(path.relative(root, path.join(d, e.name))); };
    walk(root);
    expect(found).toEqual([path.join('claude', 'transcripts', 'chats', 'ok.jsonl')]);
  });

  it('one chat that cannot be read does not keep the others out, leaves nothing half-written, and is reported', async () => {
    const lines = ['{"a":1}\n'];
    const source = held([row('claude-code:bad', lines), row('claude-code:good', lines)], { 'claude-code:good': lines });
    await expect(copyHeldChats(source, root)).rejects.toThrow();
    expect(fs.readdirSync(file('claude/transcripts/Recipes'))).toEqual(['good.jsonl']);
  });

  it('a shorter copy that says something else is kept beside the longer one', async () => {
    fs.mkdirSync(file('claude/transcripts/Recipes'), { recursive: true });
    fs.writeFileSync(file('claude/transcripts/Recipes/one.jsonl'), '{"mine":1}\n');
    const lines = ['{"a":1}\n', '{"a":2}\n'];
    await copyHeldChats(held([row('claude-code:one', lines)], { 'claude-code:one': lines }), root);
    const names = fs.readdirSync(file('claude/transcripts/Recipes')).sort();
    expect(fs.readFileSync(file('claude/transcripts/Recipes/one.jsonl'), 'utf8')).toBe(lines.join(''));
    const kept = names.find((n) => n.includes('.diverged-'))!;
    expect(fs.readFileSync(file(`claude/transcripts/Recipes/${kept}`), 'utf8')).toBe('{"mine":1}\n');
  });
});
