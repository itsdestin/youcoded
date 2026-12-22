// YouCoded's own chats keep each helper's conversation in a file beside the chat that used it. Those files are part of that chat: they must never be copied or listed as chats of their own.
// Real service, temp folders, made-up lines.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import { deriveRootId } from '../../src/main/mesh/replicator/directory';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const header = (id: string, parent?: string): string => `${JSON.stringify({ v: 1, sessionId: id, harnessId: 'h', binding: {}, cwd: '/synthetic/project', createdAt: 1, ...(parent ? { parentSessionId: parent, sessionKind: 'specialist' } : {}) })}\n`;
const line = (text: string): string => `${JSON.stringify({ type: 'user-message', uuid: text, timestamp: 1, data: { text } })}\n`;
const write = (dir: string, id: string, body: string): string => { const d = path.join(dir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); const f = path.join(d, `${id}.jsonl`); fs.writeFileSync(f, body); return f; };

describe('native helper files are not chats', () => {
  it('a helper file is neither copied nor listed; one copied before this rule disappears from the list and stays on disk', async () => {
    W = serviceWorld(['A']); const A = await W.boot('A'); await A.svc.createSet(); await W.quiet();
    write(A.nativeDir, 'parent-1', header('parent-1') + line('hello'));
    const helper = write(A.nativeDir, 'child-1', header('child-1', 'parent-1') + line('work'));
    // a header still being written says nothing yet: wait, do not guess that it is a chat
    const half = write(A.nativeDir, 'child-2', header('child-2', 'parent-1').slice(0, 20));
    await A.svc.chatFeedPoke();
    expect((await A.svc.chats()).map((r) => r.chatId)).toEqual(['native:parent-1']);
    fs.writeFileSync(half, header('child-2', 'parent-1') + line('later'));
    await A.svc.chatFeedPoke();
    expect((await A.svc.chats()).map((r) => r.chatId)).toEqual(['native:parent-1']);
    expect(fs.existsSync(helper)).toBe(true);
  }, 120_000);

  it('a helper that an earlier version already copied as a chat is left out of the list on every device, and nothing is deleted', async () => {
    W = serviceWorld(['A']); const A = await W.boot('A'); await A.svc.createSet(); await W.quiet();
    write(A.nativeDir, 'parent-1', header('parent-1') + line('hello'));
    await A.svc.chatFeedPoke();
    // what an earlier version left behind: the helper's lines copied into the store as a chat of their own
    const { rep, store, setId } = A.svc.repParts();
    const self = Buffer.from(A.svc.status().deviceId, 'hex'); const nonce = Buffer.alloc(16, 7);
    const version = deriveRootId(setId, 'native:child-9', self, nonce);
    await rep.createVersion({ version, chatId: 'native:child-9', runtime: 'native', parent: null, forkLine: null, forkHash: null, token: null, nonce });
    const head = await store.head(await rep.localId(version));
    await rep.appendLocal(version, [Buffer.from(header('child-9', 'parent-1')), Buffer.from(line('work'))], { lines: head.lines, hash: head.hash });
    expect((await A.svc.chats()).map((r) => r.chatId)).toEqual(['native:parent-1']);
    // nothing was removed: the copy is still in the store
    expect((await store.head(await rep.localId(version))).lines).toBe(2);
  }, 120_000);
});
