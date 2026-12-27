// The read-only view of a chat's second version: a copy asked for by name is that stored copy or an error, never another one. Two real
// MeshServices and one chat kept as two copies (two files of it on one device), synthetic lines in temporary folders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { readConversation } from '../../src/main/chatsearch-index/refs-service';
import type { ChatsearchReadResponse } from '../../src/shared/chatsearch-refs';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { setActiveMeshUi(null); vi.restoreAllMocks(); await W?.stopAll(); });

const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const turn = (n: number): Buffer[] => [cc.user(`q ${n}`, { sessionId: ID, uuid: `u${n}` }), cc.block(`m${n}`, 'end_turn', 'text', { sessionId: ID, message: { id: `m${n}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: `a ${n}` }] } }), cc.turnDuration()];
const said = (r: ChatsearchReadResponse): string[] => (r.ok ? r.events.filter((e) => e.type === 'user-message').map((e) => String((e.data as { text?: string }).text)) : [`error:${r.error}`]);
const ask = (copy?: string, more: object = {}) => readConversation({ provider: 'claude', id: ID, ...(copy === undefined ? {} : { copy }), ...more });

describe('a second version', () => {
  it('each stored copy reads as itself, and a copy that cannot be read is an error, never another one', async () => {
    W = serviceWorld(['A', 'B']);
    const chatRoots = (name: string) => ({ chatRoots: [{ runtime: 'claude-code' as const, dir: path.join(W.dirs[name], 'home', '.claude', 'projects') }] });
    const A = await W.boot('A', chatRoots('A')); const B = await W.boot('B', chatRoots('B'));
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    const inFolder = (home: string, folder: string): string => { const d = path.join(home, '.claude', 'projects', folder); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${ID}.jsonl`); };
    const f1 = inFolder(A.home, '-folder-one'); const f2 = inFolder(A.home, '-folder-two');
    fs.writeFileSync(f1, Buffer.concat([...turn(1), ...turn(2), ...turn(3)]));
    fs.writeFileSync(f2, Buffer.concat([...turn(1), ...turn(9)]));
    const old = new Date(Date.now() - 600_000); fs.utimesSync(f1, old, old);
    await A.svc.chatFeedPoke();
    const row = async () => (await B.svc.chats()).find((r) => r.chatId === `claude-code:${ID}`);
    await W.until(async () => { const r = await row(); return !!r && r.versions.length === 2 && r.versions.every((v) => v.lines === (v.lines > 6 ? 9 : 6)); }, 'B holds both copies whole', 60_000);
    const versions = (await row())!.versions;
    // B also has a file of the chat, which is what a plain read may fall back to
    fs.writeFileSync(inFolder(B.home, '-synthetic-project'), Buffer.concat(turn(7)));
    vi.spyOn(os, 'homedir').mockReturnValue(B.home);
    setActiveMeshUi(new MeshDevicesUi(B.svc) as never);

    const read = await Promise.all(versions.map(async (v) => said(await ask(v.version))));
    expect(read.map((r) => r.join()).sort()).toEqual(['q 1,q 2,q 3', 'q 1,q 9']);

    const unable = { ok: false, error: '' };
    expect(await ask('ab'.repeat(16)), 'a copy the Mesh no longer holds').toEqual(unable);
    expect(await ask('ab'.repeat(16), { before: 3 }), 'nor for an older page').toEqual(unable);
    setActiveMeshUi(null);
    expect(await ask(versions[0].version), 'the Mesh off').toEqual(unable);
    expect(said(await ask()), 'a plain read still uses the file').toEqual(['q 7']);
  }, 240_000);
});
