// @vitest-environment node
// What Projects counts for the imported-chats folder and for Home.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProjectsIndex } from '../src/main/artifacts/projects-index';
import { listAllFiles } from '../src/main/artifacts/read-service';
import { RECORD_NAME } from '../src/main/chat-import/run-import';

const file = path.join(os.homedir(), '.claude', 'youcoded-folders.json');
let tmp = '';
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(file, { force: true }); });

function saved(...folders: string[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(folders.map((p) => ({ path: p, nickname: path.basename(p), addedAt: 1 }))));
}

describe('project counts', () => {
  it('reports how many chats were imported into a folder', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'counts-'));
    fs.mkdirSync(path.join(tmp, 'Claude'));
    fs.writeFileSync(path.join(tmp, 'Claude', 'a.md'), 'a');
    fs.writeFileSync(path.join(tmp, RECORD_NAME), JSON.stringify({ version: 1, chats: { 'claude:a': {}, 'claude:b': {} } }));
    saved(tmp);
    const [row] = (await listProjectsIndex({ withCounts: true })).projects;
    expect(row.importedChatCount).toBe(2);
    expect((await listAllFiles(tmp) as any).importedChats).toBe(2);
  });

  it('marks Home as not counted rather than leaving a zero to show', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'counts-'));
    saved(os.homedir(), tmp);
    const rows = (await listProjectsIndex({ withCounts: true })).projects;
    expect(rows[0].filesUncounted).toBe(true);
    expect(rows[1].filesUncounted).toBeUndefined();
    expect(rows[1].importedChatCount).toBeUndefined();
  });
});
