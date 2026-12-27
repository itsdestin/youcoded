// One chat reads the same in the past-chat list of every device: each kind of chat × its file on the other device or not × changed on either side × changed while the other is off.
// Two REAL mesh services; each list is built the way the app builds it (the kind's own file list → listPastSessions → the records bridge's records → mergeMeshRows).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ store: null as unknown, naming: null as { get(p: string, i: string): Promise<unknown> } | null, nameless: false }));
vi.mock('../../src/main/mesh/first-message', async (real) => { const m = await real<typeof import('../../src/main/mesh/first-message')>(); return { firstMessageName: async (k: never, f: string) => (app.nameless ? null : m.firstMessageName(k, f)) }; });
vi.mock('../../src/main/conversations/service', () => ({ getConversationStore: () => app.store, getNamingRecord: async (p: string, i: string) => app.naming?.get(p, i) ?? null, buildLocalProjectResolver: () => async (r: { originalPath: string }) => r.originalPath || null }));

import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { startRecordsBridge } from '../../src/main/mesh-records-bridge';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import { createNamingStore } from '../../src/main/conversations/naming-store';
import { listPastSessions } from '../../src/main/session-browser';
import { SessionStore } from '../../src/main/harness/session-store';
import { NativeHome } from '../../src/main/native-home';
import { AgyStore } from '../../src/main/agy/store';
import { ROW_FIELDS } from '../../src/main/mesh/browse-rows';
import { withMeshChats } from '../../src/main/mesh-lists';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { onLocalRecordChange } from '../../src/main/conversations/record-changes';
import type { PastSession } from '../../src/shared/types';
import { providerOfKind, type MeshChatKind } from '../../src/shared/mesh-chat-kind';

let W: ReturnType<typeof serviceWorld>;
type Side = { store: ReturnType<typeof createConversationStore>; naming: ReturnType<typeof createNamingStore>; ui: MeshDevicesUi; stop: () => void; ready: Promise<void> };
const sides: Record<string, Side> = {};
let current = '';
afterEach(async () => { for (const k of Object.keys(sides)) { sides[k].stop(); delete sides[k]; } app.store = null; app.naming = null; setActiveMeshUi(null); await W?.stopAll(); });

function attach(n: string): void {
  sides[n]?.stop();
  const personal = path.join(W.dirs[n], 'Personal'); fs.mkdirSync(personal, { recursive: true });
  const store = sides[n]?.store ?? createConversationStore(path.join(personal, 'Conversations'));
  const naming = sides[n]?.naming ?? createNamingStore(path.join(personal, 'Names'));
  const ui = new MeshDevicesUi(W.devs[n].svc);
  const b = startRecordsBridge(ui, { personalRoot: () => personal, store: () => store, naming, chatModes: { of: async () => ({}), apply: async () => false }, localChanges: (fn) => onLocalRecordChange((c) => { if (current === n) fn(c); }) });
  sides[n] = { store, naming, ui, stop: b.stop, ready: b.ready };
}

const FIRST = 'plan the spring garden beds with raised boxes along the south fence please';
const KINDS: MeshChatKind[] = ['claude-code', 'native', 'antigravity'];
const DIR = { 'claude-code': 'claudeDir', native: 'nativeDir', antigravity: 'agyDir' } as const;
/** What the list shows for a chat nothing has named: each kind cuts the first message where its own app list cuts it. */
const OPENING: Record<MeshChatKind, string> = { 'claude-code': 'plan the spring garden beds with raised boxes…', native: FIRST.slice(0, 60), antigravity: FIRST.slice(0, 60) };

function transcript(kind: MeshChatKind, id: string): Buffer {
  const at = new Date().toISOString();
  // (real lines carry their time, and a file under 500 bytes is not listed at all)
  if (kind === 'claude-code') return Buffer.concat([cc.user(FIRST, { sessionId: id, timestamp: at, cwd: '/synthetic-project' }), ...Array.from({ length: 4 }, (_, i) => cc.block(`m${i}`, 'end_turn', 'text', { sessionId: id, timestamp: at, cwd: '/synthetic-project' }))]);
  const header = kind === 'native' ? { v: 1, sessionId: id, cwd: '/synthetic-project', createdAt: at, harnessId: 'chat', binding: { providerId: 'p', modelId: 'm' } } : { v: 1, provider: 'antigravity', sessionId: id, cwd: '/synthetic-project', model: 'm', createdAt: at };
  const line = (type: string, data: object, n: number): object => ({ type, sessionId: id, uuid: `${id}-${n}`, timestamp: Date.parse(at), data });
  return Buffer.from([header, line('user-message', { text: FIRST }, 1), line('assistant-text', { text: 'ok' }, 2), line('turn-complete', { model: 'm' }, 3)].map((l) => `${JSON.stringify(l)}\n`).join(''));
}

/** The id this device runs or keeps the chat under: its own, or the second one of a chat that moved away and back. */
function runningId(n: string, id: string): string {
  for (const kind of KINDS) { const placed = W.devs[n].svc.placedSessionOf(`${kind}:${id}`); if (placed) return placed; }
  return id;
}
/** The list a device shows, for one chat. */
async function row(n: string, chatId: string) {
  const d = W.devs[n];
  const id = runningId(n, chatId);
  app.store = sides[n].store; app.naming = sides[n].naming;
  const native = (await new SessionStore(new NativeHome(d.home)).listAsync()).map((e) => ({ ...e, provider: 'native' as const }));
  const agy = await new AgyStore(d.home).list();
  const local = await listPastSessions(undefined, native, d.claudeDir, agy);
  setActiveMeshUi(sides[n].ui);
  const rows = (await withMeshChats(Promise.resolve(local), new Set())).filter((r) => r.sessionId === id);
  if (rows.length !== 1) return { rows: rows.length };
  return shared(rows[0]);
}
/** The fields the table says are equal, each in one comparable form (an absent flag, tag list or note reads as none). */
const FORM: { [K in keyof PastSession]?: (r: PastSession) => unknown } = {
  tags: (r) => [...(r.tags ?? [])].sort(), note: (r) => r.note ?? '', flags: (r) => [!!r.flags?.priority, !!r.flags?.complete],
  projectPath: (r) => path.basename(r.projectPath), provider: (r) => r.provider ?? 'claude',
};
function shared(r: PastSession) {
  const out: Record<string, unknown> = {};
  for (const [k, how] of Object.entries(ROW_FIELDS) as Array<[keyof PastSession, string]>) if (how === 'same') out[k] = FORM[k] ? FORM[k](r) : r[k];
  return { ...out, priority: !!r.flags?.priority, complete: !!r.flags?.complete } as Record<string, unknown> & { name?: string };
}
type Shown = { name?: string; tags?: string[]; note?: string; priority?: boolean; complete?: boolean };
/** Both lists show these values, and agree on everything else. */
async function same(id: string, want: Shown, when: string): Promise<void> {
  let a: unknown; let b: unknown;
  try {
    await W.until(async () => { a = await row('A', id); b = await row('B', id); return JSON.stringify(a) === JSON.stringify(b) && Object.entries(want).every(([k, v]) => JSON.stringify((a as never)[k]) === JSON.stringify(v)); }, when, 30_000, 500);
  } catch { expect({ when, A: a, B: b }).toEqual({ when, A: { ...(a as object), ...want }, B: { ...(a as object), ...want } }); }
}

/** A person's edit on one device, the two writes the app makes (ipc/session.ts): this device's record when it has the chat's file, and the Mesh. */
async function edit(n: string, kind: MeshChatKind, chatId: string, what: { rename?: string; flag?: [string, boolean]; note?: string }): Promise<void> {
  const chat = `${kind}:${chatId}`; const id = runningId(n, chatId); const p = providerOfKind(kind); const { store, naming, ui } = sides[n];
  const hasFile = fs.existsSync(path.join(W.devs[n][DIR[kind]], '-synthetic-project', `${id}.jsonl`));
  current = n;
  const at = new Date(W.clock.now()).toISOString();   // the world's clock, which the Mesh's own times come from
  if (what.rename !== undefined) { if (hasFile) { await naming.mutate(p, id, (c) => ({ ...c, manual: what.rename!, manualAt: at })); await store.setTitle(p, id, what.rename); } await ui.renameChat(chat, what.rename); }
  if (what.flag) { if (hasFile) await store.setFlag(p, id, what.flag[0], what.flag[1], at); await ui.flagChat(chat, what.flag[0], what.flag[1]); }
  if (what.note !== undefined) { if (hasFile) await store.setNote(p, id, what.note, at); await ui.setSetting(chat, 'note', what.note); }
  current = '';
}
/** The app's own title, as the device running the chat stores and tells it. */
async function autoTitle(kind: MeshChatKind, id: string, title: string): Promise<void> {
  const p = providerOfKind(kind);
  await sides.A.naming.mutate(p, id, (c) => ({ ...c, auto: title, autoAt: new Date().toISOString() }));
  await sides.A.store.setTitle(p, id, title);
  await sides.A.ui.titleGenerated(`${kind}:${id}`, title);
}

/** Puts the chat's file on a device: new, or the very bytes another device holds. */
function write(n: string, kind: MeshChatKind, id: string, from?: string): void {
  const dir = path.join(W.devs[n][DIR[kind]], '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  if (from) fs.copyFileSync(path.join(W.devs[from][DIR[kind]], '-synthetic-project', `${id}.jsonl`), file);
  else fs.writeFileSync(file, transcript(kind, id));
}
async function copyToB(kind: MeshChatKind, id: string): Promise<void> {
  const there = path.join(W.devs.B[DIR[kind]], '-synthetic-project'); fs.mkdirSync(there, { recursive: true });
  fs.copyFileSync(path.join(W.devs.A[DIR[kind]], '-synthetic-project', `${id}.jsonl`), path.join(there, `${id}.jsonl`));
  await W.devs.B.svc.chatFeedPoke();
}
/** What a person had done on a device before it could tell anyone: only that device's own records hold it. */
type Before = { typed?: [string, number]; auto?: string; flags?: Array<[string, boolean, number]>; note?: [string, number] };
async function setBefore(n: string, kind: MeshChatKind, id: string, b: Before): Promise<void> {
  const p = providerOfKind(kind); const store = createConversationStore(path.join(W.dirs[n], 'Personal', 'Conversations')); const naming = createNamingStore(path.join(W.dirs[n], 'Personal', 'Names'));
  const at = (t: number): string => new Date(Date.parse('2026-01-01T00:00:00Z') + t * 60_000).toISOString();
  await store.upsert({ id, provider: p, projectName: 'project', originalPath: '/synthetic-project', title: 'Untitled', lastActive: at(0) });
  if (b.auto) { await naming.mutate(p, id, (c) => ({ ...c, auto: b.auto!, autoAt: at(0) })); await store.setTitle(p, id, b.auto); }
  if (b.typed) { await naming.mutate(p, id, (c) => ({ ...c, manual: b.typed![0], manualAt: at(b.typed![1]) })); await store.setTitle(p, id, b.typed[0]); }
  for (const [flag, on, t] of b.flags ?? []) await store.setFlag(p, id, flag, on, at(t));
  if (b.note) await store.setNote(p, id, b.note[0], at(b.note[1]));
}

async function start(kind: MeshChatKind, id: string, fileOnB: boolean, before?: { A?: Before; B?: Before }): Promise<void> {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  if (before) {
    write('A', kind, id);
    if (fileOnB) write('B', kind, id, 'A');
    for (const n of ['A', 'B'] as const) if (before[n]) await setBefore(n, kind, id, before[n]!);
  }
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
  attach('A'); attach('B'); await sides.A.ready; await sides.B.ready;
  if (!before) write('A', kind, id);
  await W.devs.A.svc.chatFeedPoke();
  await W.until(async () => await W.devs.B.svc.knowsChat(`${kind}:${id}`), 'B knows the chat', 30_000);
  // the device that runs a chat keeps a record of it, unnamed until something names it
  if (!before) await sides.A.store.upsert({ id, provider: providerOfKind(kind), projectName: 'project', originalPath: '/synthetic-project', title: 'Untitled', lastActive: new Date().toISOString() });
  if (before && fileOnB) await W.devs.B.svc.chatFeedPoke();
  else if (fileOnB) await copyToB(kind, id);
}
async function off(n: string): Promise<void> { sides[n].stop(); await W.stop(n); }
async function on(n: string): Promise<void> { await W.boot(n); attach(n); await sides[n].ready; }

describe.each(KINDS)('a %s chat reads the same on both devices', (kind) => {
  it.each([false, true])('file on the other device: %s', async (fileOnB) => {
    const id = `5e0c2a11-9b7d-4c33-8f10-${String(KINDS.indexOf(kind))}a5b6c7d8e9${fileOnB ? 'f' : '0'}`;
    await start(kind, id, fileOnB);
    await same(id, { name: OPENING[kind], tags: [], note: '', priority: false, complete: false }, 'nothing has named it');
    await autoTitle(kind, id, 'Spring beds');
    await same(id, { name: 'Spring beds' }, 'the automatic title');
    await autoTitle(kind, id, 'Spring garden beds');
    await same(id, { name: 'Spring garden beds' }, 'a newer automatic title');
    await edit('A', kind, id, { flag: ['priority', true] }); await edit('A', kind, id, { flag: ['complete', true] }); await edit('A', kind, id, { flag: ['tag:t1', true] }); await edit('A', kind, id, { note: 'buy seeds' });
    await same(id, { priority: true, complete: true, tags: ['t1'], note: 'buy seeds' }, 'pin, complete, tag and note set where it runs');
    await edit('B', kind, id, { flag: ['priority', false] }); await edit('B', kind, id, { flag: ['complete', false] }); await edit('B', kind, id, { flag: ['tag:t2', true] }); await edit('B', kind, id, { note: 'and soil' });
    await same(id, { priority: false, complete: false, tags: ['t1', 't2'], note: 'and soil' }, 'changed on the other device');
    await edit('B', kind, id, { rename: 'Garden plan' });
    await same(id, { name: 'Garden plan' }, 'renamed on the other device');
    await off('B');
    W.clock.jump(5_000);
    await edit('A', kind, id, { rename: 'Garden plan 2' }); await edit('A', kind, id, { flag: ['tag:t1', false] }); await edit('A', kind, id, { flag: ['priority', true] }); await edit('A', kind, id, { note: 'order timber' });
    await on('B');
    await same(id, { name: 'Garden plan 2', tags: ['t2'], priority: true, note: 'order timber' }, 'changed while the other device was off');
    await off('A');
    W.clock.jump(5_000);
    await edit('B', kind, id, { rename: 'Garden plan 3' }); await edit('B', kind, id, { flag: ['tag:t2', false] }); await edit('B', kind, id, { flag: ['complete', true] }); await edit('B', kind, id, { note: '' });
    await on('A');
    await same(id, { name: 'Garden plan 3', tags: [], complete: true, note: '' }, 'changed while the device running it was off');
    if (!fileOnB) {
      await edit('B', kind, id, { note: 'kept', flag: ['tag:t3', true] });
      await same(id, { note: 'kept', tags: ['t3'] }, 'set before the file is on the other device');
      await copyToB(kind, id);
      await same(id, { name: 'Garden plan 3', tags: ['t3'], complete: true, priority: true, note: 'kept' }, 'the file arrives there afterwards');
    }
  }, 300_000);
});

describe.each(KINDS)('a %s chat registered before it had a name', (kind) => {
  it('gets its first message as its name the next time its computer starts, though nobody types in it', async () => {
    const id = `7a1d4c22-1111-4c33-8f10-${String(KINDS.indexOf(kind))}a5b6c7d8e9aa`;
    app.nameless = true;
    await start(kind, id, false);
    await W.until(async () => (await row('B', id)).name === 'Untitled', 'listed with no name', 30_000, 500);
    app.nameless = false;
    await off('A'); await on('A');
    await same(id, { name: OPENING[kind] }, 'named after the restart');
  }, 180_000);
});

describe.each(KINDS)('a %s chat that moved away and back', (kind) => {
  it('keeps its name, pin, complete, tags and note on both devices, and on the chat as it runs again', async () => {
    const id = `9c3b2a11-2222-4c33-8f10-${String(KINDS.indexOf(kind))}a5b6c7d8e9bb`; const chat = `${kind}:${id}`;
    await start(kind, id, false);
    await autoTitle(kind, id, 'Spring beds');
    await edit('A', kind, id, { rename: 'Garden plan' }); await edit('A', kind, id, { flag: ['priority', true] }); await edit('A', kind, id, { flag: ['complete', true] }); await edit('A', kind, id, { flag: ['tag:t1', true] }); await edit('A', kind, id, { note: 'buy seeds' });
    const before = { name: 'Garden plan', priority: true, complete: true, tags: ['t1'], note: 'buy seeds' };
    await same(id, before, 'before it moves');
    const file = (n: string): string => path.join(W.devs[n][DIR[kind]], '-synthetic-project', `${runningId(n, id)}.jsonl`);
    const move = async (to: 'A' | 'B'): Promise<void> => {
      await W.devs[to].svc.takeOver(chat, { reason: 'chip', knowing: true });
      await W.until(async () => (await W.devs[to].svc.chats()).find((r) => r.chatId === chat)?.hostDevice === W.devs[to].svc.status().deviceId && fs.existsSync(file(to)), `the chat is on ${to}`, 60_000);
    };
    await move('B');
    await same(id, before, 'moved away');
    await edit('B', kind, id, { flag: ['tag:t2', true] }); await edit('B', kind, id, { note: 'and soil' }); await edit('B', kind, id, { rename: 'Garden plan B' });
    const away = { ...before, name: 'Garden plan B', tags: ['t1', 't2'], note: 'and soil' };
    await same(id, away, 'changed where it moved to');
    // the old file here no longer matches, so the chat comes back beside it (Claude Code: under a second id)
    if (kind === 'claude-code') fs.writeFileSync(path.join(W.devs.A.claudeDir, '-synthetic-project', `${id}.jsonl`), transcript(kind, id).toString().replace('plan the spring', 'PLAN the spring'));
    await move('A');
    if (kind === 'claude-code') expect(runningId('A', id)).not.toBe(id);
    await same(id, away, 'moved back');
    // what the header of the running chat reads
    const run = runningId('A', id); const p = providerOfKind(kind);
    await W.until(async () => (await sides.A.store.get(p, run))?.note === 'and soil', 'the running chat has its note', 30_000, 500);
    expect((await sides.A.naming.get(p, run))?.manual).toBe('Garden plan B');
    expect(Object.entries((await sides.A.store.get(p, run))!.flags).filter(([, v]) => v.value).map(([k]) => k).sort()).toEqual(['complete', 'priority', 'tag:t1', 'tag:t2']);
    await edit('A', kind, id, { flag: ['tag:t1', false] }); await edit('A', kind, id, { note: 'order timber' }); await edit('A', kind, id, { flag: ['complete', false] });
    await same(id, { ...away, tags: ['t2'], note: 'order timber', complete: false }, 'changed after it came back');
  }, 360_000);
});

describe.each(KINDS)('a %s chat set up before the devices were paired', (kind) => {
  const id = `b4d01c33-3333-4c33-8f10-${String(KINDS.indexOf(kind))}a5b6c7d8e9cc`;
  it.each([false, true])('set on the computer that has it travels (file on the other: %s)', async (fileOnB) => {
    await start(kind, id, fileOnB, { A: { auto: 'Spring beds', typed: ['My beds', 1], flags: [['priority', true, 1], ['complete', true, 1], ['tag:t1', true, 1]], note: ['buy seeds', 1] } });
    await same(id, { name: 'My beds', priority: true, complete: true, tags: ['t1'], note: 'buy seeds' }, 'everything set before pairing');
  }, 180_000);
  it('an automatic title given before pairing travels', async () => {
    await start(kind, id, false, { A: { auto: 'Spring beds' } });
    await same(id, { name: 'Spring beds' }, 'the automatic title from before pairing');
  }, 180_000);
  // THE RULE when both had set something: the one set later wins (name, pin, complete, each tag, note); tags set on either side are all kept; a note that was cleared, or never written, never beats one with words.
  it.each([['A', true], ['B', true], ['A', false], ['B', false]] as const)('set differently on both: the later one wins (here %s; file on the other: %s)', async (later, fileOnB) => {
    const early: Before = { typed: ['Early name', 1], flags: [['priority', true, 1], ['complete', false, 1], ['tag:t1', true, 1]], note: ['early note', 1] };
    const late: Before = { typed: ['Late name', 2], flags: [['priority', false, 2], ['complete', true, 2], ['tag:t2', true, 2]], note: ['late note', 2] };
    await start(kind, id, fileOnB, later === 'A' ? { A: late, B: early } : { A: early, B: late });
    await same(id, { name: 'Late name', priority: false, complete: true, tags: ['t1', 't2'], note: 'late note' }, 'the later of the two');
  }, 180_000);
  it('a note cleared later never beats one with words', async () => {
    await start(kind, id, true, { A: { note: ['buy seeds', 1] }, B: { note: ['', 2] } });
    await same(id, { note: 'buy seeds' }, 'the note with words');
  }, 180_000);
  it('a name typed on one computer beats the automatic title of the other, whichever came later', async () => {
    await start(kind, id, true, { A: { auto: 'Spring beds' }, B: { typed: ['My beds', 1] } });
    await same(id, { name: 'My beds' }, 'the typed name');
  }, 180_000);
});

describe.each(KINDS)('a %s chat renamed on a computer whose sync is not yet telling anyone', (kind) => {
  it('lists the typed name there at once, not the first message', async () => {
    const id = `d8e21f44-4444-4c33-8f10-${String(KINDS.indexOf(kind))}a5b6c7d8e9dd`;
    await start(kind, id, false);
    await sides.A.store.setTitle(providerOfKind(kind), id, 'My beds');
    await sides.A.naming.mutate(providerOfKind(kind), id, (c) => ({ ...c, manual: 'My beds', manualAt: new Date(W.clock.now()).toISOString() }));
    expect((await row('A', id)).name).toBe('My beds');
  }, 180_000);
});
