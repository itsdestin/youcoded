// A chat continued without its project can leave a copy of its transcript under the talk-only scratch folder's slug. No list may show that folder as a project, or show the chat twice.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listPastSessions, isTalkOnlyScratchSlug } from '../src/main/session-browser';

const ID = 'fabdfedc-0000-4000-8000-000000000000';
const REAL = '-home-destin-projT';
const SCRATCH = '-home-destin--config-youcoded-talk-only-shared';
const FX = path.join(__dirname, 'fixtures', 'chatsearch', 'claude-session.jsonl');
function tree(slugs: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-slug-'));
  for (const s of slugs) { fs.mkdirSync(path.join(dir, s), { recursive: true }); fs.copyFileSync(FX, path.join(dir, s, `${ID}.jsonl`)); }
  return dir;
}

describe('the talk-only scratch folder is never a project in a list', () => {
  it('knows the scratch slug', () => {
    expect(isTalkOnlyScratchSlug(SCRATCH)).toBe(true);
    expect(isTalkOnlyScratchSlug(REAL)).toBe(false);
  });
  it('the same conversation under its real slug and the scratch slug is ONE row, named for the real project', async () => {
    const rows = await listPastSessions(undefined, [], tree([REAL, SCRATCH]));
    expect(rows.filter((r) => r.sessionId === ID)).toHaveLength(1);
    expect(rows[0].projectSlug).toBe(REAL);
  });
  it('the order the folders are read in does not matter', async () => {
    const rows = await listPastSessions(undefined, [], tree([SCRATCH, REAL]));
    expect(rows).toHaveLength(1); expect(rows[0].projectSlug).toBe(REAL);
  });
  it('a chat whose only file is the scratch copy still shows once', async () => {
    const rows = await listPastSessions(undefined, [], tree([SCRATCH]));
    expect(rows).toHaveLength(1);
  });
});
