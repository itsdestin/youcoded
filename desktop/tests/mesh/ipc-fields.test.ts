// Every field of every Mesh request reaches the engine layer. The handlers in main/ipc/mesh.ts rebuild requests field by field, and a field left out is lost without a
// word (a model picked in "Continue here" was, so the app asked for it for ever). Each row below is typed `Required<request>`: a new field fails typecheck until it is
// listed here, and then fails this test until the handler passes it on. A new channel fails until it has a row.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { meshChannels, meshVisitChannels } from '../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { newChatWish } from '../../src/main/mesh/watch/policy';
import { bridgeMethods } from '../../src/shared/bridge-methods';
import type { MeshChannelTypes, MeshNewChatWish } from '../../src/shared/mesh-devices-types';

const reached: unknown[] = [];
/** Stands in for the engine layer: any method, and what it was called with. */
const spy = (extra: Record<string, unknown> = {}) => new Proxy(extra, { get: (t, name: string) => (name in t ? t[name] : (...args: unknown[]) => { reached.push([name, ...args]); return { ok: true }; }) });

vi.mock('electron', () => ({ app: { getPath: () => '/nowhere' }, ipcMain: {} }));
vi.mock('../../src/main/mesh/battery', () => ({ writeBatteryAskShown: async (_dir: string, shown: boolean) => { reached.push(['writeBatteryAskShown', shown]); } }));
vi.mock('../../src/main/mesh/switchover/restore-github', () => ({ restoreFromGithubNow: async () => { reached.push(['restoreFromGithubNow']); return { ok: true }; } }));

type Channel = keyof MeshChannelTypes;
/** `full`: every field. `other`: a different value for every field. `given`: what else must change for that field to mean anything. */
type Row<R> = { full: Required<R>; other: Required<R>; given?: { [K in keyof R]?: Partial<R> } };
type Takes<R> = R extends void ? null : string extends keyof R ? null : Row<R>;
type Table = { [N in Channel]: Takes<MeshChannelTypes[N]['request']> };

const pick = { providerId: 'p1', modelId: 'm1' }; const pick2 = { providerId: 'p2', modelId: 'm2' };
const [fileA, fileB] = ['one', 'other'].map((text) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-fields-')), text); fs.writeFileSync(f, text); return f; });
const move: Row<MeshChannelTypes['mesh:move-chat']['request']> = {
  full: { talk: true, press: 'p1', chatId: 'c', version: 'v', sessionId: 's', to: 'd', model: 'sonnet', binding: pick },
  other: { talk: false, press: 'p2', chatId: 'c2', version: 'v2', sessionId: 's2', to: 'd2', model: 'opus', binding: pick2 },
};
const wish: Required<MeshNewChatWish> = { kind: 'claude-code', project: '/p', model: 'sonnet', provider: 'claude', preset: null, effort: 'high', fast: true, mode: 'plan' };
const second = { full: { chatId: 'c', version: 'v' }, other: { chatId: 'c2', version: 'v2' } };
const file = { full: { folder: '/f', path: 'a' }, other: { folder: '/g', path: 'b' } };
const on = { full: { on: true }, other: { on: false } };
const visited = { full: { chatId: 'c' }, other: { chatId: 'c2' } };
const device = { full: { device: 'd' }, other: { device: 'd2' } };

const ROWS: Table = {
  'mesh:state': null, 'mesh:add-open': null, 'mesh:add-close': null, 'mesh:join-cancel': null, 'mesh:notices': null, 'mesh:chats': null,
  'mesh:fetch-project-active': null, 'mesh:other-projects': null, 'mesh:note-switched': null, 'mesh:sync-problems': null, 'mesh:restore-from-github': null, 'mesh:backup-now': null,
  'mesh:trash-list': null, 'mesh:trash-restore-all': null, 'mesh:battery-exemption-status': null, 'mesh:battery-exemption-request': null,
  'mesh:battery-ask-shown': null, 'mesh:direct-get': null, 'mesh:direct-ask-shown': null, 'mesh:make-super-host': null, 'mesh:remove-super-host': null,
  'mesh:add-decide': { full: { approve: true, id: 'q', number: '1' }, other: { approve: false, id: 'q2', number: '2' } },
  'mesh:join': { full: { code: 'a' }, other: { code: 'b' } },
  'mesh:join-decide': { full: { approve: true, number: '1' }, other: { approve: false, number: '2' } },
  'mesh:remove-preview': device,
  'mesh:remove': { full: { devices: ['d'] }, other: { devices: ['d2'] } },
  'mesh:stale-answer': { full: { device: 'd', remove: true }, other: { device: 'd2', remove: false } },
  'mesh:notices-ack': { full: { keys: ['k'] }, other: { keys: ['k2'] } },
  'mesh:visit-record': visited, 'mesh:visit-try-again': visited, 'mesh:visit-started': visited, 'mesh:visit-send-back': visited,
  'mesh:open-chat': { full: { chatId: 'c', look: true }, other: { chatId: 'c2', look: false } },
  'mesh:cancel-open-chat': { full: { chatId: 'c' }, other: { chatId: 'c2' } },
  'mesh:continue-here': {
    full: { press: 'p1', chatId: 'c', version: 'v', talkOnly: true, restricted: true, startedSession: 's', binding: pick, model: 'sonnet' },
    other: { press: 'p2', chatId: 'c2', version: 'v2', talkOnly: false, restricted: false, startedSession: 's2', binding: pick2, model: 'haiku' },
  },
  'mesh:unsent': { full: { version: 'v', drop: 'x' }, other: { version: 'v2', drop: 'y' } },
  'mesh:resume-second-version': { full: { chatId: 'c', version: 'v', model: 'sonnet', binding: pick }, other: { chatId: 'c2', version: 'v2', model: 'haiku', binding: pick2 } },
  'mesh:delete-second-version': second,
  'mesh:move-facts': move,
  'mesh:move-chat': move,
  'mesh:cancel-move': { full: { chatId: 'c', version: 'v', sessionId: 's', press: 'p1', look: true }, other: { chatId: 'c2', version: 'v2', sessionId: 's2', press: 'p2', look: false } },
  'mesh:new-chat-offer': device,
  'mesh:new-chat-start': { full: { device: 'd', request: 'r', wish }, other: { device: 'd2', request: 'r2', wish: { ...wish, model: 'opus' } } },
  // a pasted picture travels as bytes; a file travels as its path (and only when there are no bytes)
  'mesh:upload-attachment': {
    full: { sessionId: 'w', name: 'n', localPath: fileA, data: 'YWJj' }, other: { sessionId: 'w2', name: 'n2', localPath: fileB, data: 'ZGVm' },
    given: { localPath: { data: undefined } },
  },
  'mesh:watch-terminal': { full: { sessionId: 'w', on: true, since: 5, cols: 48 }, other: { sessionId: 'w2', on: false, since: 7, cols: 60 } },
  'mesh:watch-call': { full: { sessionId: 'w', name: 'n', payload: { a: 1 } }, other: { sessionId: 'w2', name: 'n2', payload: { a: 2 } } },
  'mesh:fetch-project-facts': { full: { chatId: 'c', version: 'v', to: 'd' }, other: { chatId: 'c2', version: 'v2', to: 'd2' } },
  // `to`, `status` and `stop` are about a copy running on the other device; `moving` is about one made here
  'mesh:fetch-project': {
    full: { chatId: 'c', existing: 'combine', moving: true, to: 'd', status: false, stop: false },
    other: { chatId: 'c2', existing: 'apart', moving: false as never, to: 'd2', status: true, stop: true },
    given: { moving: { to: undefined } },
  },
  'mesh:fetch-project-cancel': { full: { job: 'j' }, other: { job: 'j2' } },
  'mesh:resetup-project': { full: { project: 'p' }, other: { project: 'q' } },
  'mesh:rename-for-windows': { full: { project: 'p', changes: [{ path: 'a?', to: 'a' }] }, other: { project: 'q', changes: [] } },
  'mesh:locate-project': { full: { project: 'p', folder: '/f', confirmed: true }, other: { project: 'q', folder: '/g', confirmed: false } },
  'mesh:project-files': { full: { folder: '/f' }, other: { folder: '/g' } },
  'mesh:watched-files': { full: { chatId: 'c', paths: ['a'] }, other: { chatId: 'c2', paths: ['b'] } },
  'mesh:project-file-get': file,
  'mesh:project-file-stop': file,
  'mesh:trash-restore': { full: { ids: ['i'] }, other: { ids: ['i2'] } },
  'mesh:battery-ask-shown-set': { full: { shown: true }, other: { shown: false } },
  'mesh:direct-ask-shown-set': { full: { shown: true }, other: { shown: false } },
  'mesh:direct-set': { full: { enabled: true }, other: { enabled: false } },
  'mesh:set-cloud-caching': on,
  'mesh:set-keep-old-chats': on,
  'mesh:rename-device': { full: { name: 'a' }, other: { name: 'b' } },
  'mesh:restore-from-backup': { full: { provider: 'github' }, other: { provider: 'drive' } },
};

const handler = (name: string) => [...meshChannels, ...meshVisitChannels].find((c) => c.name === name)!.handler as (req: unknown, ctx: unknown) => unknown;
/** What the engine layer saw for one request, and what was answered. */
async function seen(name: string, req: unknown): Promise<string> {
  reached.length = 0;
  setActiveMeshUi(spy({ chatFacts: (id: unknown) => { reached.push(['chatFacts', id]); return []; } }) as never);
  bindRemoteChats(spy({ owns: (id: string) => { reached.push(['owns', id]); return true; } }) as never);
  const answer = await handler(name)(req, { sender: { id: 1 }, desktop: undefined, audienceId: -1 /* a visiting browser's calls answer no one else */ });
  return JSON.stringify([reached, answer], (_k, v: unknown) => (v === undefined ? '(absent)' : v));
}
afterEach(() => { setActiveMeshUi(null); bindRemoteChats(null); });
afterAll(() => { for (const f of [fileA, fileB]) fs.rmSync(path.dirname(f), { recursive: true, force: true }); });

describe('every field of a Mesh request reaches the engine layer', () => {
  it('every Mesh channel has a row here', () => {
    expect([...meshChannels, ...meshVisitChannels].map((c) => c.name).filter((n) => !(n in ROWS))).toEqual([]);
  });
  const fields = Object.entries(ROWS).flatMap(([name, row]) => (row ? Object.keys(row.full).map((field) => [name, field] as const) : []));
  it.each(fields)('%s passes on "%s"', async (name, field) => {
    const row = ROWS[name as Channel] as unknown as { full: Record<string, unknown>; other: Record<string, unknown>; given?: Record<string, object> };
    const base = { ...row.full, ...row.given?.[field] };
    const changed = { ...base, [field]: row.other[field] };
    expect(await seen(name, changed)).not.toBe(await seen(name, base));
  });
  // the one request checked again field by field past the handler
  it.each(Object.keys(wish))('a new chat keeps its "%s"', (field) => {
    const full: Required<MeshNewChatWish> = field === 'preset' ? { ...wish, kind: 'native', mode: 'ask', preset: 'careful' } : wish;
    expect(newChatWish(full)?.[field as keyof MeshNewChatWish]).toBe(full[field as keyof MeshNewChatWish]);
  });
  // the computer's preload and the phone's shim both send through bridgeMethods
  it.each(['continueHere', 'moveFacts', 'moveChat', 'unsent', 'startChatOn', 'uploadAttachment', 'watchTerminal', 'fetchProjectFacts', 'fetchProject', 'cancelFetchProject', 'resetupProject', 'restoreFromBackup'] as const)('the bridge sends %s whole', async (method) => {
    const call = vi.fn(async () => ({ ok: true }));
    const request = { anything: 1, added: 'later' };
    await (bridgeMethods({ call }).mesh[method] as (r: unknown) => unknown)(request);
    expect((call.mock.calls[0] as unknown[])[1]).toBe(request);
  });
});
