// The Mesh shares the person's own files in ~/YouCoded/Personal and leaves out the folders listed in APP_PERSONAL_FOLDERS. A folder the app adds there
// later and does not list would travel to every device as if it were the person's. This reads the source and fails on any unlisted name.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_PERSONAL_FOLDERS, isAppPersonalPath } from '../src/main/sync-spaces/personal-folders';
import { PAGES_DIR } from '../src/main/pages/pages-store';

const SRC = path.join(__dirname, '../src/main');
// Names joined in a file that also knows the Personal folder, but onto some other folder.
const ELSEWHERE = new Set(['YouCoded', 'Personal', 'Projects', 'Removed' /* inside ProjectSync */]);

/** Every capitalised folder name joined onto a path in a file that deals with the Personal folder (a literal, or a constant holding one). */
function joinedNames(text: string, constants: Map<string, string>): string[] {
  const out: string[] = [];
  if (!/personal(Root|Dir|_ROOT)/i.test(text)) return out;
  for (const m of text.matchAll(/\b(?:join|resolve)\(((?:[^()]|\([^()]*\))*)\)/g)) {
    for (const arg of m[1].split(',').slice(1)) {
      const a = arg.trim(); const name = /^'([^']*)'$/.exec(a)?.[1] ?? constants.get(a);
      if (name && /^[A-Z]/.test(name)) out.push(name.split('/')[0]);
    }
  }
  return out;
}

describe('every folder the app keeps in Personal is listed', () => {
  const files = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f));
  const texts = files.map((f) => [f, fs.readFileSync(path.join(SRC, f), 'utf8')] as const);
  const constants = new Map<string, string>();
  for (const [, t] of texts) for (const m of t.matchAll(/const (\w+_DIR) = '([^']+)'/g)) constants.set(m[1], m[2]);

  it('finds the known ones (so an empty result cannot pass)', () => {
    const found = new Set(texts.flatMap(([, t]) => joinedNames(t, constants)));
    for (const f of ['Conversations', 'Tags', 'ProjectSync', 'Devices', 'Handoffs', 'Leases', PAGES_DIR]) expect(found).toContain(f);
  });

  it('and no unlisted one', () => {
    const listed = new Set<string>(APP_PERSONAL_FOLDERS);
    const unlisted = texts.flatMap(([f, t]) => joinedNames(t, constants).filter((n) => !listed.has(n) && !ELSEWHERE.has(n)).map((n) => `${f}: ${n}`));
    expect(unlisted).toEqual([]);
  });

  it('a listed folder is kept out however it is spelled; the person\'s own are not', () => {
    const id = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b0001';
    const own: Record<string, string> = { ConversationNames: 'x', Tags: `tag_${id}.json`, ProjectSync: 'x', Pages: 'x', Devices: `${id} (from Laptop, 2026-10-05).json`, Leases: `${id}.json`, Handoffs: `claude/${id}.json`, Conversations: `native/transcripts/work/${id}.jsonl` };
    for (const f of APP_PERSONAL_FOLDERS) for (const d of [f, f.toUpperCase(), `${f.toLowerCase()}.`]) expect(isAppPersonalPath(`${d}/${own[f]}`), `${d}/${own[f]}`).toBe(true);
    for (const p of [`Conversations/claude/${id}.json`, `conversations/Claude/${id.toUpperCase()}.json.12.3.tmp`, `CONVER~1/claude/${id}.json`]) expect(isAppPersonalPath(p), p).toBe(true);
    // a person's own folder of the same name
    for (const p of ['Leases/flat 2.pdf', 'Leases', 'Tags/holiday.jpg', 'Devices/router.md', `Devices/old/${id}.json`, 'Pages of my novel/1.md', 'Handoffs/monday.md', 'Handoffs/claude/notes.md', 'Conversations/with mum.txt', 'Conversations/claude/ideas.md', `Recipes/Leases/${id}.json`]) expect(isAppPersonalPath(p), p).toBe(false);
    for (const p of ['.youcoded/x', '.YouCoded./x', '.git/config', '.DS_Store', '._photo.jpg', '.Trash-1000/x', 'YOUCOD~1/x']) expect(isAppPersonalPath(p), p).toBe(true);
    for (const p of ['notes.txt', 'Recipes/soup.md', 'work/Tags/a', 'Conversations about dinner.txt', '.gitignore', '.obsidian/app.json', '.hidden', '.youcoded-notes']) expect(isAppPersonalPath(p), p).toBe(false);
  });
});
