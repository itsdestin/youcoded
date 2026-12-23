// files.md bug 4: the records bridge starts once, with the app. A device that pairs for the first time afterwards must still get (and give) tags, project
// names, notes and Pages without a restart.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JoinWorld, until } from './join-world';
import { cc } from './support/store/fixtures';
import { MeshProject } from '../../src/main/mesh/files/project';
import { startRecordsBridge, type RecordsMesh } from '../../src/main/mesh-records-bridge';
import { createTagRegistry } from '../../src/main/conversations/tag-registry';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import type { MeshService } from '../../src/main/mesh/service';

let W: JoinWorld | null = null;
const stops: Array<() => void> = [];
afterEach(async () => { for (const s of stops.splice(0)) s(); await W?.close(); W = null; });

async function app(name: string, svc: MeshService): Promise<{ tags: ReturnType<typeof createTagRegistry>; pages: string; personal: string }> {
  const personal = path.join(W!.devs.get(name)!.dir, 'Personal');
  fs.mkdirSync(path.join(personal, 'Pages'), { recursive: true });
  const tags = createTagRegistry(path.join(personal, 'Tags'));
  await tags.create(`from ${name}`, 'tag-gray');   // made before any pairing
  fs.writeFileSync(path.join(personal, 'Pages', `${name}.txt`), name);
  fs.writeFileSync(path.join(personal, `file-${name}.txt`), name);
  const store = createConversationStore(path.join(personal, 'Conversations'));
  // a chat of this device with a pin, a tag and a note from before any pairing
  const session = name === 'A' ? 'aaaaaaaa-6c1e-4f0a-9d57-3a1c2e4b7f11' : 'bbbbbbbb-6c1e-4f0a-9d57-3a1c2e4b7f11';
  const dir = path.join(W!.devs.get(name)!.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), Buffer.concat([cc.user(`hello from ${name}`, { sessionId: session }), cc.block('m1', 'end_turn', 'text', { sessionId: session }), cc.turnDuration()]));
  await store.setFlag('claude', session, 'priority', true); await store.setFlag('claude', session, 'tag:tag_a', true); await store.setNote('claude', session, `note of ${name}`);
  await svc.chatFeedPoke();
  const b = startRecordsBridge(svc as unknown as RecordsMesh, { personalRoot: () => personal, store: () => store, localChanges: () => () => undefined });
  stops.push(b.stop); await b.ready;
  return { tags, pages: path.join(personal, 'Pages'), personal };
}

const labels = async (s: Awaited<ReturnType<typeof app>>): Promise<string> => (await s.tags.list()).map((t) => t.label).sort().join();

describe.each([['each a set of one already (the app\'s default)', true], ['neither in a device set yet', false]])('first pairing, %s', (_n, setOfOne) => {
  it('brings tags and Pages across both ways without a restart', async () => {
    W = await new JoinWorld().init();
    // WHY a slower heartbeat than the world's 600 ms (the app's is 30 s): that chatter alone is over the relay message allowance, and pieces of files yield to
    // everything else (send-budget.ts tryBulk), so on a busy computer Pages could wait past any limit.
    const opts = { setOfOne, headsEveryMs: 5_000, files: { env: { YOUCODED_MESH_FILES: '1' } } };
    await W.boot('A', opts); await W.boot('B', opts);
    const a = await app('A', W.get('A')); const b = await app('B', W.get('B'));
    if (setOfOne) await W.pair('A', 'B'); else await W.makeSet('A', 'B');
    await until(async () => (await labels(b)) === 'from A,from B', 'B has both tags', 60_000);
    await until(async () => (await labels(a)) === 'from A,from B', 'A has both tags', 60_000);
    await until(() => fs.existsSync(path.join(b.pages, 'A.txt')) && fs.existsSync(path.join(a.pages, 'B.txt')), 'Pages cross', 90_000);
    for (const [n, other, session] of [['A', 'B', 'bbbbbbbb'], ['B', 'A', 'aaaaaaaa']] as const) {
      const chat = `claude-code:${session}-6c1e-4f0a-9d57-3a1c2e4b7f11`;
      await until(async () => { const f = await W!.get(n).flagsOf(chat); return f.priority === true && f['tag:tag_a'] === true && (await W!.get(n).settingsOf(chat)).note === `note of ${other}`; }, `${n} has the pin, tag and note of ${other}'s chat`, 60_000);
    }
    await until(() => fs.existsSync(path.join(b.personal, 'file-A.txt')) && fs.existsSync(path.join(a.personal, 'file-B.txt')), 'own files in Personal cross', 90_000);
  }, 240_000);
});

// Forced: the new device's share of the person's own files is still starting when it moves into the other device's set.
it('the person\'s own files still cross when sharing them was still starting while the devices paired', async () => {
  W = await new JoinWorld().init();
  const opts = { setOfOne: true, headsEveryMs: 5_000, files: { env: { YOUCODED_MESH_FILES: '1' } } };
  await W.boot('A', opts); await W.boot('B', opts);
  const a = await app('A', W.get('A'));
  const bDir = W.devs.get('B')!.dir;
  let release!: () => void; const paired = new Promise<void>((r) => { release = r; });
  const real = MeshProject.prototype.init; let held = false;
  const spy = vi.spyOn(MeshProject.prototype, 'init').mockImplementation(async function (this: MeshProject) {
    const mine = !held && this.o.projectId === 'personal-files' && this.o.space.root.includes(path.basename(bDir));
    if (mine) held = true;
    await real.call(this);
    if (mine) await paired;
  });
  try {
    const starting = app('B', W.get('B'));
    await until(() => held, 'B is sharing its own files', 60_000);
    await W.pair('A', 'B');
    release();
    const b = await starting;
    await until(() => fs.existsSync(path.join(b.personal, 'file-A.txt')) && fs.existsSync(path.join(a.personal, 'file-B.txt')), 'own files in Personal cross', 90_000);
  } finally { release(); spy.mockRestore(); }
}, 240_000);

// The bridge gives up on a folder (quietly, until the next start) when project files are not running at the moment it is told a set began. It was told
// before they were started, so whether Pages and the person's own files crossed after a first pairing depended on which side won a race.
it('when told a new device set has started, project files are already running', async () => {
  W = await new JoinWorld().init();
  const a = await W.boot('A', { files: { env: { YOUCODED_MESH_FILES: '1' } } });
  const folder = path.join(W.devs.get('A')!.dir, 'Personal', 'Pages');
  const shared: Array<Promise<boolean>> = [];
  stops.push(a.onLogStart(() => { shared.push(a.syncPersonalPages(folder)); }));
  await a.createSet();
  await until(() => shared.length > 0, 'told that the set started', 60_000);
  expect(await shared[0]).toBe(true);
}, 120_000);
