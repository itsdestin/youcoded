// What a launch leaves behind for Claude Code chats: each record names the folder the chat ran in,
// and a diverged chat stays held. Drives the launch repair and the catch-up scan together.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createConversationStore, type ConversationStore } from '../src/main/conversations/conversation-store';
import { reconcile } from '../src/main/conversations/reconciler';
import { runSlugRepair } from '../src/main/conversations/slug-repair';
import { heldForkIds } from '../src/main/conversations/slug-repair-state';
import { ccProjectSlug } from '../src/main/slug-encoding';

const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';

let home: string;
let projectsDir: string;
let store: ConversationStore;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-location-')));
  projectsDir = path.join(home, '.claude', 'projects');
  store = createConversationStore(path.join(home, 'space', 'Conversations'));
  process.env.YOUCODED_SLUG_REPAIR_STATE = path.join(home, 'held.json');
});
afterEach(() => {
  delete process.env.YOUCODED_SLUG_REPAIR_STATE;
  fs.rmSync(home, { recursive: true, force: true });
});

function folder(name: string): string {
  const p = path.join(home, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function write(file: string, cwd: string, uuids: string[]): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, uuids.map((uuid) => JSON.stringify({
    type: 'user', uuid, cwd, timestamp: '2026-01-01T00:00:00Z', message: { content: 'hello '.repeat(100) },
  })).join('\n') + '\n');
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old, old);
  return file;
}
const local = (cwd: string, id = SID) => path.join(projectsDir, ccProjectSlug(cwd), `${id}.jsonl`);
const spaceCopy = (bucket: string, id = SID) => path.join(store.root(), 'claude', 'transcripts', bucket, `${id}.jsonl`);

// One launch: the repair runs first, then the scan (as main.ts orders them).
async function launch(knownFolders: string[]): Promise<void> {
  await runSlugRepair({ homeDir: home, projectsDir, store, spaceRoot: store.root(), knownFolders });
  await reconcile({ projectsDir, topicsDir: path.join(home, 'topics'), store, device: 'here', knownFolders, mirror: () => {} });
  await runSlugRepair({ homeDir: home, projectsDir, store, spaceRoot: store.root(), knownFolders });
}

describe('where a Claude Code chat is filed after launch', () => {
  it('gives a new terminal chat in a hyphenated folder its location and full project name', async () => {
    const p = folder('my-project');
    write(local(p), p, ['u1']);
    await launch([p]);
    expect(await store.get('claude', SID)).toMatchObject({
      projectName: 'my-project', originalPath: p, transcriptRef: `claude/transcripts/my-project/${SID}.jsonl`,
    });
  });

  it('corrects an existing record that has no location and a shortened name', async () => {
    const p = folder('my-project');
    write(local(p), p, ['u1']);
    await store.upsert({ id: SID, provider: 'claude', projectName: 'project', lastActive: '2026-06-01T00:00:00.000Z', title: 'kept', transcriptRef: `claude/transcripts/project/${SID}.jsonl` });
    await launch([p]);
    expect(await store.get('claude', SID)).toMatchObject({
      projectName: 'my-project', originalPath: p, title: 'kept', lastActive: '2026-06-01T00:00:00.000Z',
      transcriptRef: `claude/transcripts/my-project/${SID}.jsonl`,
    });
  });

  it('tells apart two folders whose names encode the same way', async () => {
    const dotted = folder('a.b');
    const dashed = folder('a-b');
    expect(ccProjectSlug(dotted)).toBe(ccProjectSlug(dashed));
    write(local(dotted, SID), dotted, ['u1']);
    write(local(dashed, SID2), dashed, ['u2']);
    await launch([dotted, dashed]);
    expect(await store.get('claude', SID)).toMatchObject({ projectName: 'a.b', originalPath: dotted });
    expect(await store.get('claude', SID2)).toMatchObject({ projectName: 'a-b', originalPath: dashed });
  });

  it('keeps an already held chat held while both copies exist, and releases it once one is gone', async () => {
    const p = folder('my-project');
    const a = write(local(p), p, ['u1', 'mine']);
    const b = write(spaceCopy('my-project'), p, ['u1', 'theirs']);
    await store.upsert({ id: SID, provider: 'claude', projectName: 'my-project', originalPath: p, lastActive: '2026-06-01T00:00:00.000Z', transcriptRef: `claude/transcripts/my-project/${SID}.jsonl` });
    fs.writeFileSync(path.join(home, 'held.json'), JSON.stringify({ v: 1, deferred: {}, surfacedForks: [{ id: SID, paths: [a, b] }] }));
    const before = [fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8')];
    await launch([p]);
    expect(heldForkIds().has(SID)).toBe(true);
    expect([fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8')]).toEqual(before);
    fs.rmSync(b);
    await launch([p]);
    expect(heldForkIds().has(SID)).toBe(false);
  });

  it('holds a chat whose copy under the right name differs from the one on this computer', async () => {
    const p = folder('my-project');
    write(local(p), p, ['u1', 'mine']);
    const right = write(spaceCopy('my-project'), p, ['u1', 'theirs']);
    write(spaceCopy('project'), p, ['u1', 'mine']);
    await store.upsert({ id: SID, provider: 'claude', projectName: 'project', lastActive: '2026-06-01T00:00:00.000Z', transcriptRef: `claude/transcripts/project/${SID}.jsonl` });
    const before = fs.readFileSync(right, 'utf8');
    await launch([p]);
    expect(heldForkIds().has(SID)).toBe(true);
    expect(fs.readFileSync(right, 'utf8')).toBe(before);
    expect((await store.get('claude', SID))?.projectName).toBe('project');
  });

  it('carries a longer synced copy to the corrected name, so no message drops out', async () => {
    const p = folder('my-project');
    write(local(p), p, ['u1', 'u2']);
    write(spaceCopy('project'), p, ['u1', 'u2', 'u3']);
    await store.upsert({ id: SID, provider: 'claude', projectName: 'project', lastActive: '2026-06-01T00:00:00.000Z', transcriptRef: `claude/transcripts/project/${SID}.jsonl` });
    await launch([p]);
    const rec = await store.get('claude', SID);
    expect(rec?.projectName).toBe('my-project');
    expect(fs.readFileSync(path.join(store.root(), rec!.transcriptRef), 'utf8')).toContain('"u3"');
  });

});
