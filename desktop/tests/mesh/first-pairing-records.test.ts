// files.md bug 4: the records bridge starts once, with the app. A device that pairs for the first time afterwards must still get (and give) tags, project
// names, notes and Pages without a restart.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JoinWorld, until } from './join-world';
import { startRecordsBridge, type RecordsMesh } from '../../src/main/mesh-records-bridge';
import { createTagRegistry } from '../../src/main/conversations/tag-registry';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import type { MeshService } from '../../src/main/mesh/service';

let W: JoinWorld | null = null;
const stops: Array<() => void> = [];
afterEach(async () => { for (const s of stops.splice(0)) s(); await W?.close(); W = null; });

async function app(name: string, svc: MeshService): Promise<{ tags: ReturnType<typeof createTagRegistry>; pages: string }> {
  const personal = path.join(W!.devs.get(name)!.dir, 'Personal');
  fs.mkdirSync(path.join(personal, 'Pages'), { recursive: true });
  const tags = createTagRegistry(path.join(personal, 'Tags'));
  await tags.create(`from ${name}`, 'tag-gray');   // made before any pairing
  fs.writeFileSync(path.join(personal, 'Pages', `${name}.txt`), name);
  fs.writeFileSync(path.join(personal, `file-${name}.txt`), name);
  const store = createConversationStore(path.join(personal, 'Conversations'));
  const b = startRecordsBridge(svc as unknown as RecordsMesh, { personalRoot: () => personal, store: () => store, localChanges: () => () => undefined });
  stops.push(b.stop); await b.ready;
  return { tags, pages: path.join(personal, 'Pages'), personal };
}

const labels = async (s: Awaited<ReturnType<typeof app>>): Promise<string> => (await s.tags.list()).map((t) => t.label).sort().join();

describe.each([['each a set of one already (the app\'s default)', true], ['neither in a device set yet', false]])('first pairing, %s', (_n, setOfOne) => {
  it('brings tags and Pages across both ways without a restart', async () => {
    W = await new JoinWorld().init();
    const opts = { setOfOne, files: { env: { YOUCODED_MESH_FILES: '1' } } };
    await W.boot('A', opts); await W.boot('B', opts);
    const a = await app('A', W.get('A')); const b = await app('B', W.get('B'));
    if (setOfOne) await W.pair('A', 'B'); else await W.makeSet('A', 'B');
    await until(async () => (await labels(b)) === 'from A,from B', 'B has both tags', 60_000);
    await until(async () => (await labels(a)) === 'from A,from B', 'A has both tags', 60_000);
    await until(() => fs.existsSync(path.join(b.pages, 'A.txt')) && fs.existsSync(path.join(a.pages, 'B.txt')), 'Pages cross', 90_000);
    await until(() => fs.existsSync(path.join(b.personal, 'file-A.txt')) && fs.existsSync(path.join(a.personal, 'file-B.txt')), 'own files in Personal cross', 90_000);
  }, 240_000);
});
