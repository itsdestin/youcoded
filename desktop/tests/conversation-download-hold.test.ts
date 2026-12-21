// The download sweep can run before the catch-up scan has looked at a chat (at launch and after any
// later pull), so it must not write over a chat whose misfiled record points at a different copy.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const h = vi.hoisted(() => ({ saved: [] as Array<{ path: string }> }));
vi.mock('../src/main/conversations/reconciler', () => ({ reconcile: () => new Promise<number>(() => {}) })); // the scan never gets there
vi.mock('../src/main/saved-folders', () => ({ readFolders: () => h.saved }));
vi.mock('../src/main/sync-spaces/service', () => ({
  onSyncSpacesEvent: () => () => {},
  syncSpacesSyncNow: async () => ({ ok: true }),
  syncSpacesSyncNowAwaited: async () => {},
  getManagedRoots: () => null,
}));

import * as service from '../src/main/conversations/service';
import { heldForkIds } from '../src/main/conversations/slug-repair-state';
import { createConversationStore } from '../src/main/conversations/conversation-store';
import { ccProjectSlug } from '../src/main/slug-encoding';

const SID = '11111111-1111-4111-8111-111111111111';
let home: string;
let folder: string;
let local: string;
let localText: string;

const lines = (...uuids: string[]) => uuids.map((uuid) => JSON.stringify({ type: 'user', uuid, cwd: folder })).join('\n') + '\n';
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-download-')));
  folder = path.join(home, 'my-project');
  fs.mkdirSync(folder);
  h.saved = [{ path: folder }];
  process.env.YOUCODED_SLUG_REPAIR_STATE = path.join(home, 'held.json');
  local = path.join(home, 'projects', ccProjectSlug(folder), `${SID}.jsonl`);
  localText = lines('u1', 'mine');
  write(local, localText);
});
afterEach(() => {
  service.stopConversationStore();
  delete process.env.YOUCODED_SLUG_REPAIR_STATE;
  fs.rmSync(home, { recursive: true, force: true });
});

async function start(record: { projectName: string; originalPath?: string }): Promise<void> {
  const root = path.join(home, 'Conversations');
  write(path.join(root, 'claude', 'transcripts', record.projectName, `${SID}.jsonl`), lines('u1', 'theirs', 'and-more'));
  await createConversationStore(root).upsert({
    id: SID, provider: 'claude', ...record, transcriptRef: `claude/transcripts/${record.projectName}/${SID}.jsonl`,
  });
  await service.startConversationStore({
    conversationsRoot: root, projectsDir: path.join(home, 'projects'), topicsDir: path.join(home, 'topics'),
    device: 'here', nativeHomeRoot: path.join(home, 'native'),
  });
}

const settled = () => vi.waitFor(() => {
  expect(heldForkIds().has(SID) || fs.readFileSync(local, 'utf8') !== localText).toBe(true);
}, { timeout: 5000 });

describe('download sync before the scan', () => {
  it('holds instead of overwriting when the record has the wrong project name', async () => {
    await start({ projectName: 'project', originalPath: folder });
    await settled();
    expect(fs.readFileSync(local, 'utf8')).toBe(localText);
    expect(heldForkIds().has(SID)).toBe(true);
  });

  it('holds instead of overwriting when the record has no location', async () => {
    await start({ projectName: 'my-project' });
    await settled();
    expect(fs.readFileSync(local, 'utf8')).toBe(localText);
    expect(heldForkIds().has(SID)).toBe(true);
  });

  it('holds on the single-chat download too', async () => {
    service.pauseSweeps(); // the sweep stays out of the way
    await start({ projectName: 'project', originalPath: folder });
    await service.materializeOne(SID, folder);
    service.resumeSweeps();
    expect(fs.readFileSync(local, 'utf8')).toBe(localText);
    expect(heldForkIds().has(SID)).toBe(true);
  });
});
