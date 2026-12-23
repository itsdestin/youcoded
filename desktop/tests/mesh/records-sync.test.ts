// Tags, projects and notes between two REAL mesh services (in-memory relay, virtual clock), through the real registries and the records bridge:
// an edit on one device reaches the other's files, concurrent edits agree, the one-time import is safe to repeat, and nothing echoes.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { startRecordsBridge, type RecordsMesh } from '../../src/main/mesh-records-bridge';
import { createTagRegistry } from '../../src/main/conversations/tag-registry';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import { createNamingStore } from '../../src/main/conversations/naming-store';
import { chatFacts } from '../../src/main/mesh/chat-facts';
import { emitLocalRecordChange, onLocalRecordChange, type RecordChange } from '../../src/main/conversations/record-changes';
import { markProjectRemoved, readProjectRegistry, readRemovedProjects, setProjectDescription, setProjectDisplayName, setProjectStopped, ensureProjectEntry } from '../../src/main/sync-spaces/project-registry';
import { projectKey, tagKey } from '../../src/main/mesh/control/settings';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { told.length = 0; shown.length = 0; for (const k of Object.keys(placedHere)) delete placedHere[k]; for (const k of Object.keys(generated)) delete generated[k]; for (const k of Object.keys(sides)) { sides[k].stop(); delete sides[k]; } await W?.stopAll(); });

const SESSION = '1c9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f11';
const CHAT = `claude-code:${SESSION}`;
/** The file a device placed a chat in under a fresh name ("device:chat" -> session id), as a takeover does. */
const placedHere: Record<string, string> = {};
const REPO = (n: string): string => `repo-${n}`;
/** The names each device's bridge asked its open tabs to show. */
/** A generated (not typed) chat name to answer with, where a test has no chat files to make a real one. */
const generated: Record<string, string> = {};
const shown: Array<{ name: string; chat: string; title: string; renamed: boolean }> = [];

/** One device's side of the app: its own Personal folder, its own conversation records, a bridge to its service. Two devices share one process, so each edit is announced only to the bridge of the device making it. */
let current = '';
/** What each device's bridge told its screens after a change from the other device. */
const told: Array<{ name: string; what: string; detail?: unknown }> = [];
const sides: Record<string, { personal: string; tags: ReturnType<typeof createTagRegistry>; store: ReturnType<typeof createConversationStore>; naming: ReturnType<typeof createNamingStore>; stop: () => void; wrote: number; ready: Promise<void>; modes: Record<string, { effort?: string; fast?: boolean }> }> = {};
function attach(name: string, svc: RecordsMesh): void {
  sides[name]?.stop();
  const personal = sides[name]?.personal ?? path.join(W.dirs[name], 'Personal');
  fs.mkdirSync(personal, { recursive: true });
  const store = sides[name]?.store ?? createConversationStore(path.join(personal, 'Conversations'));
  const side = { personal, tags: createTagRegistry(path.join(personal, 'Tags')), store, naming: sides[name]?.naming ?? createNamingStore(path.join(personal, 'Names')), wrote: 0, stop: () => undefined as void, ready: Promise.resolve(), modes: sides[name]?.modes ?? {} };
  // counts the entries this device really made (a value the Mesh already held writes none): the no-echo guard
  const counted: RecordsMesh = { ...svc, settingsOf: (k) => svc.settingsOf(k), recordSettings: () => svc.recordSettings(), chatSettings: () => svc.chatSettings(), onRecordChange: (cb) => svc.onRecordChange(cb), flagsOf: (c) => svc.flagsOf(c), flagTimesOf: (c) => (svc as Required<RecordsMesh>).flagTimesOf(c), flagChat: (c, n, o, at) => svc.flagChat(c, n, o, at), knowsChat: (c) => svc.knowsChat(c), nameOfChat: async (c) => (generated[c] ? { title: generated[c], renamed: false, at: 0 } : (svc as Required<RecordsMesh>).nameOfChat(c)), renameChat: (c, t) => (svc as Required<RecordsMesh>).renameChat(c, t), titleGenerated: (c, t) => (svc as Required<RecordsMesh>).titleGenerated(c, t), chatKeyFor: (kind, id) => Object.entries(placedHere).find(([k, v]) => v === id && k.startsWith(`${name}:`))?.[0].slice(name.length + 1) ?? `${kind}:${id}`, placedSessionOf: (c) => placedHere[`${name}:${c}`] ?? null, holdsChatFile: (c) => `${name}:${c}` in placedHere || (svc as Required<RecordsMesh>).holdsChatFile(c),
    settingTimesOf: (k) => svc.settingTimesOf(k), setSetting: async (k, f, v, at, keep) => { const r = await svc.setSetting(k, f, v, at, keep); if (r) side.wrote++; return r; } };
  const b = startRecordsBridge(counted, { refreshed: (what, detail) => { told.push({ name, what, detail }); }, personalRoot: () => personal, store: () => store, naming: side.naming, shown: (chat, title, how) => { shown.push({ name, chat, title, renamed: how.renamed }); }, localChanges: (fn: (c: RecordChange) => void) => onLocalRecordChange((c) => { if (current === name) fn(c); }),
    // each device keeps its own chat settings (two devices share one process, so the app's real file would be shared)
    chatModes: { of: async (id) => ({ ...(side.modes[id] ?? {}) }), apply: async (id, p) => { const b = side.modes[id] ?? {}; const n = { ...b, ...(p.effort !== undefined ? { effort: p.effort } : {}), ...(p.fast !== undefined ? { fast: p.fast } : {}) }; const changed = JSON.stringify(n) !== JSON.stringify(b); side.modes[id] = n; return changed; } } });
  side.stop = b.stop; side.ready = b.ready; sides[name] = side;
}
const as = async <T>(name: string, fn: () => Promise<T>): Promise<T> => { current = name; try { return await fn(); } finally { current = ''; } };
const tagLabels = async (n: string): Promise<string[]> => (await sides[n].tags.list()).map((t) => `${t.label}|${t.color}${t.archived ? '|archived' : ''}`);

async function twoDevices(): Promise<void> {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
  attach('A', A.svc); attach('B', B.svc);
  await sides.A.ready; await sides.B.ready;
}
async function reboot(n: string): Promise<void> { const d = await W.boot(n); attach(n, d.svc); await sides[n].ready; }

describe('tags', () => {
  it('a tag created, renamed and recoloured on one device shows the same on the other', async () => {
    await twoDevices();
    const t = await as('A', () => sides.A.tags.create('Taxes', 'tag-gray'));
    await W.until(async () => (await tagLabels('B')).length === 1, 'the tag reaches B', 20_000);
    expect(await tagLabels('B')).toEqual(['Taxes|tag-gray']);
    await as('A', () => sides.A.tags.update(t.id, { label: 'Taxes 2027', color: 'tag-red' }));
    await W.until(async () => (await tagLabels('B'))[0] === 'Taxes 2027|tag-red', 'the rename and colour reach B', 20_000);
    await as('B', () => sides.B.tags.update(t.id, { archived: true }));
    await W.until(async () => (await tagLabels('A'))[0] === 'Taxes 2027|tag-red|archived', 'B archiving it reaches A', 20_000);
    await as('A', () => sides.A.tags.delete(t.id));
    await W.until(async () => (await tagLabels('B')).length === 0, 'the delete reaches B', 20_000);
  }, 120_000);

  it('nothing echoes: a device that only receives a change writes no entry of its own, and a change settles after exactly its own fields', async () => {
    await twoDevices();
    await as('A', () => sides.A.tags.create('Echo', 'tag-gray'));
    await W.until(async () => (await tagLabels('B')).length === 1, 'the tag reaches B', 20_000);
    await W.elapse?.(30_000);
    expect(sides.B.wrote).toBe(0);
    expect(sides.A.wrote).toBe(3);            // label, color, archived: once each
    // records are not chats: they never show in the chat list on either device
    expect(await W.devs.A.svc.chats()).toEqual([]); expect(await W.devs.B.svc.chats()).toEqual([]);
  }, 120_000);

  it('edits made on both devices while each could not see the other end with one answer', async () => {
    await twoDevices();
    const t = await as('A', () => sides.A.tags.create('Base', 'tag-gray'));
    await W.until(async () => (await tagLabels('B')).length === 1, 'the tag reaches B', 20_000);
    // B is off while A renames; then A is off while B renames: neither saw the other's edit
    await W.stop('B');
    await as('A', () => sides.A.tags.update(t.id, { label: 'From A', color: 'tag-red' }));
    // the bridge sends in the background: wait until the Mesh on A holds the edit before A goes away
    await W.until(async () => (await W.devs.A.svc.settingsOf(tagKey(t.id))).color === 'tag-red', 'A holds its edit', 20_000);
    await W.stop('A');
    await reboot('B');
    W.clock.jump(5_000);   // B's edit is later by the clock; without it both would carry the same virtual time and the lower id would decide
    await as('B', () => sides.B.tags.update(t.id, { label: 'From B' }));
    await W.until(async () => (await W.devs.B.svc.settingsOf(tagKey(t.id))).label === 'From B', 'B holds its edit', 20_000);
    await reboot('A');
    await W.until(async () => (await tagLabels('A')).join() === (await tagLabels('B')).join() && (await tagLabels('A'))[0].startsWith('From'), 'both settle on one answer', 60_000);
    // per field: B's label was made later, A's colour was the only colour edit, so both are kept
    expect(await tagLabels('A')).toEqual(['From B|tag-red']);
    expect(await tagLabels('B')).toEqual(['From B|tag-red']);
  }, 180_000);
});

describe('projects', () => {
  it('a project rename and a new description reach the other device', async () => {
    await twoDevices();
    await as('A', async () => { ensureProjectEntry(sides.A.personal, { name: 'garden', repoName: REPO('garden') }); await setProjectDisplayName(sides.A.personal, 'garden', REPO('garden'), 'The Garden'); await setProjectDescription(sides.A.personal, 'garden', REPO('garden'), 'Beds and paths'); });
    await W.until(async () => { const r = (await readProjectRegistry(sides.B.personal)).find((p) => p.name === 'garden'); return r?.displayName === 'The Garden' && r.description === 'Beds and paths'; }, 'rename and description reach B', 20_000);
  }, 120_000);

  it('a project removed on one device beats a rename made at the same time on the other', async () => {
    await twoDevices();
    await as('A', async () => { await setProjectDisplayName(sides.A.personal, 'garden', REPO('garden'), 'Garden'); });
    await W.until(async () => (await readProjectRegistry(sides.B.personal)).some((p) => p.name === 'garden'), 'the project reaches B', 20_000);
    await W.stop('B');
    await as('A', async () => { await setProjectStopped(sides.A.personal, 'garden', REPO('garden')); await markProjectRemoved(sides.A.personal, 'garden'); });
    await W.until(async () => (await W.devs.A.svc.settingsOf(projectKey('garden'))).removed === true, 'A holds its removal', 20_000);
    await W.stop('A');
    await reboot('B');
    W.clock.jump(5_000);
    await as('B', async () => { await setProjectDisplayName(sides.B.personal, 'garden', REPO('garden'), 'Garden renamed'); });
    await W.until(async () => (await W.devs.B.svc.settingsOf(projectKey('garden'))).displayName === 'Garden renamed', 'B holds its rename', 20_000);
    await reboot('A');
    await W.until(async () => (await readRemovedProjects(sides.B.personal)).has('garden') && (await readRemovedProjects(sides.A.personal)).has('garden'), 'the removal reaches both', 60_000);
    for (const n of ['A', 'B']) {
      const r = (await readProjectRegistry(sides[n].personal)).find((p) => p.name === 'garden')!;
      expect(r.state).toBe('stopped');
    }
    await W.until(async () => (await readProjectRegistry(sides.A.personal)).find((p) => p.name === 'garden')?.displayName === 'Garden renamed', 'both keep the rename too (it only lost its say over the removal)', 60_000);
  }, 180_000);
});

describe('notes', () => {
  async function withChat(): Promise<void> {
    await twoDevices();
    const d = path.join(W.devs.A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${SESSION}.jsonl`), Buffer.concat([cc.user('plan the garden beds', { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION })]));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => await W.devs.B.svc.knowsChat(CHAT), 'B knows the chat', 20_000);
    // each device has a record of the chat (a synced one), which is where a note is kept
    for (const n of ['A', 'B']) await sides[n].store.upsert({ id: SESSION, provider: 'claude', projectName: 'p', originalPath: '/p', title: 'plan', lastActive: new Date().toISOString() });
  }
  it('a note saved on one device shows on the other, and one edited while the device running the chat is off arrives when it is back', async () => {
    await withChat();
    await as('A', async () => { await W.devs.A.svc.setSetting(CHAT, 'note', 'buy seeds'); });
    await W.until(async () => (await sides.B.store.get('claude', SESSION))?.note === 'buy seeds', 'the note reaches B', 20_000);
    // the screens on B are told which chat got which note, so an open Resume list and details box show it without being reopened
    expect(told.filter((t) => t.name === 'B' && t.what === 'notes').map((t) => t.detail)).toContainEqual({ sessionId: SESSION, note: 'buy seeds' });
    await W.stop('A');
    await W.devs.B.svc.setSetting(CHAT, 'note', 'buy seeds and soil');   // what the app does for a watcher when the host is away (session.ts)
    await reboot('A');
    await W.until(async () => (await sides.A.store.get('claude', SESSION))?.note === 'buy seeds and soil', 'the note reaches A once it is back', 60_000);
  }, 180_000);
});

describe('the one-time import', () => {
  it('copies what a device already holds into the Mesh, is harmless when run again, and two devices importing the same records agree on the newer one', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    // what the old sync left on each device BEFORE the Mesh bridge ran: the same tag with different names (B's newer), and a stopped project only A has
    const old = (n: string, label: string, at: string): void => {
      const dir = path.join(W.dirs[n], 'Personal', 'Tags'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'tag_old.json'), JSON.stringify({ schema: 1, id: 'tag_old', label, labelUpdatedAt: at, color: 'tag-blue', colorUpdatedAt: at, archived: false, archivedUpdatedAt: at, deleted: false, deletedUpdatedAt: at, createdAt: at }));
    };
    old('A', 'Older name', '2026-01-01T00:00:00.000Z'); old('B', 'Newer name', '2026-02-01T00:00:00.000Z');
    const pdir = path.join(W.dirs.A, 'Personal', 'ProjectSync'); fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'old-proj.json'), JSON.stringify({ schemaVersion: 1, name: 'old-proj', repoName: REPO('old-proj'), displayName: 'Old project', state: 'stopped', updatedAt: 1_700_000_000_000, description: 'was here', descriptionUpdatedAt: 1_700_000_000_000 }));
    attach('A', A.svc); attach('B', B.svc);
    await sides.A.ready; await sides.B.ready;
    await W.until(async () => (await tagLabels('A'))[0] === 'Newer name|tag-blue' && (await tagLabels('B'))[0] === 'Newer name|tag-blue', 'both devices agree on the newer tag name', 60_000);
    await W.until(async () => (await readProjectRegistry(sides.B.personal)).some((p) => p.name === 'old-proj' && p.state === 'stopped' && p.displayName === 'Old project' && p.description === 'was here'), 'B gets the stopped project A held', 60_000);
    // run again on both: nothing new is written
    const before = { a: sides.A.wrote, b: sides.B.wrote };
    attach('A', W.devs.A.svc); attach('B', W.devs.B.svc);
    await sides.A.ready; await sides.B.ready;
    expect(sides.A.wrote).toBe(0); expect(sides.B.wrote).toBe(0);
    expect(before.a + before.b).toBeGreaterThan(0);
    expect(await W.devs.A.svc.settingsOf(tagKey('tag_old'))).toEqual(await W.devs.B.svc.settingsOf(tagKey('tag_old')));
    expect(await W.devs.A.svc.settingsOf(projectKey('old-proj'))).toMatchObject({ stopped: true, displayName: 'Old project' });
  }, 180_000);
});

describe('a device that switches later (the import compares times, field by field)', () => {
  const tagFile = (n: string, label: string, at: string): void => {
    const dir = path.join(W.dirs[n], 'Personal', 'Tags'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tag_late.json'), JSON.stringify({ schema: 1, id: 'tag_late', label, labelUpdatedAt: at, color: 'tag-blue', colorUpdatedAt: at, archived: false, archivedUpdatedAt: at, deleted: false, deletedUpdatedAt: at, createdAt: at }));
  };
  async function start(): Promise<{ A: Awaited<ReturnType<typeof W.boot>>; B: Awaited<ReturnType<typeof W.boot>> }> {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    return { A, B };
  }
  it('a local field NEWER than the Mesh\'s goes in with its own time and wins on every device', async () => {
    const { A, B } = await start();
    tagFile('A', 'Desktop name', '2026-02-01T00:00:00.000Z');
    attach('A', A.svc); await sides.A.ready;                       // the desktop switched first
    tagFile('B', 'Laptop name, renamed since', '2026-03-01T00:00:00.000Z');
    attach('B', B.svc); await sides.B.ready;                       // the laptop switches later, with a newer rename
    await W.until(async () => (await tagLabels('A'))[0]?.startsWith('Laptop name') && (await tagLabels('B'))[0]?.startsWith('Laptop name'), 'the newer laptop rename wins on both', 60_000);
    expect((await W.devs.A.svc.settingTimesOf(tagKey('tag_late'))).label).toBe(Date.parse('2026-03-01T00:00:00.000Z'));   // stamped with its original time
  }, 120_000);
  it('a far-future file date is held to a day past this clock when imported, so it cannot lift every later edit out of reach', async () => {
    const { A } = await start();
    tagFile('A', 'Restored from a wrong clock', '4000-01-01T00:00:00.000Z');
    attach('A', A.svc); await sides.A.ready;
    await W.until(async () => (await tagLabels('A'))[0]?.startsWith('Restored'), 'the tag is in the Mesh', 60_000);
    const at = (await A.svc.settingTimesOf(tagKey('tag_late'))).label;
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);          // never the year 4000
    await A.svc.setSetting(tagKey('tag_late'), 'label', 'Edited afterwards');   // a later edit still goes through
    expect((await A.svc.settingsOf(tagKey('tag_late'))).label).toBe('Edited afterwards');
  }, 120_000);
  it('a local field OLDER than the Mesh\'s gives way, and the file takes the Mesh\'s value', async () => {
    const { A, B } = await start();
    tagFile('A', 'Desktop name', '2026-03-01T00:00:00.000Z');
    attach('A', A.svc); await sides.A.ready;
    tagFile('B', 'Laptop name, old', '2026-01-01T00:00:00.000Z');
    attach('B', B.svc); await sides.B.ready;
    await W.until(async () => (await tagLabels('B'))[0]?.startsWith('Desktop name') ?? false, 'the laptop takes the newer desktop name', 60_000);
    expect((await tagLabels('A'))[0]).toBe('Desktop name|tag-blue');
    expect(await W.devs.B.svc.settingsOf(tagKey('tag_late'))).toMatchObject({ label: 'Desktop name' });
  }, 120_000);
});

describe('effort and Fast mode of a chat', () => {
  // the same chat on both devices, each with a record of it
  async function withChat(): Promise<void> {
    await twoDevices();
    const d = path.join(W.devs.A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${SESSION}.jsonl`), Buffer.concat([cc.user('plan the garden beds', { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION })]));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => await W.devs.B.svc.knowsChat(CHAT), 'B knows the chat', 20_000);
    // each device has a record of the chat (the one-time carry of local values walks these)
    for (const n of ['A', 'B']) await sides[n].store.upsert({ id: SESSION, provider: 'claude', projectName: 'p', originalPath: '/p', title: 'plan', lastActive: new Date().toISOString() });
  }
  it('a change made for a chat on one device reaches the other, and never echoes back', async () => {
    await withChat();
    await as('A', async () => emitLocalRecordChange({ kind: 'chat', chat: CHAT, fields: { effort: 'high', fast: true } }));
    await W.until(async () => JSON.stringify(sides.B.modes[SESSION]) === JSON.stringify({ effort: 'high', fast: true }), 'the chat\'s effort and Fast mode reach B', 20_000);
    await as('B', async () => emitLocalRecordChange({ kind: 'chat', chat: CHAT, fields: { effort: 'low' } }));
    await W.until(async () => sides.A.modes[SESSION]?.effort === 'low', 'B\'s change reaches A', 20_000);
    expect(sides.A.modes[SESSION]).toEqual({ effort: 'low', fast: true });
    await W.elapse?.(30_000);
    expect(sides.A.wrote).toBe(2); expect(sides.B.wrote).toBe(1);    // A: effort + fast; B: effort. Nothing written back by the receiving side.
  }, 180_000);
  it('tags a chat already carried here are written to the log once at the next start, never over what the log already says, and never twice', async () => {
    await withChat();
    const before = '2026-01-01T00:00:00.000Z';   // (set long ago: the test's Mesh clock runs behind the real one that stamps records)
    await sides.A.store.setFlag('claude', SESSION, 'tag:work', true, before); await sides.A.store.setFlag('claude', SESSION, 'tag:old', true, before); await sides.A.store.setFlag('claude', SESSION, 'tag:off', false, before);
    await W.devs.B.svc.flagChat(CHAT, 'tag:old', false);                 // another device took "old" off later: that stands
    await W.until(async () => (await W.devs.A.svc.flagsOf(CHAT))['tag:old'] === false, 'A sees the other device take the tag off', 20_000);
    await W.stop('A'); await reboot('A');
    await W.until(async () => (await W.devs.B.svc.flagsOf(CHAT))['tag:work'] === true, 'the tag reaches the log everywhere', 30_000);
    expect(await W.devs.B.svc.flagsOf(CHAT)).toEqual({ 'tag:work': true, 'tag:old': false });   // "off" here writes nothing
    const n = (await W.devs.A.svc.chats()).length;                       // (a second start adds nothing: the flag is already there)
    await W.stop('A'); await reboot('A'); await W.elapse?.(20_000);
    expect(await W.devs.A.svc.flagsOf(CHAT)).toEqual({ 'tag:work': true, 'tag:old': false }); expect((await W.devs.A.svc.chats()).length).toBe(n);
  }, 180_000);
  it('a value from a build that does not know the limits is refused, so no device holds an effort that is not a level', async () => {
    await withChat();
    await expect(W.devs.A.svc.setSetting(CHAT, 'effort', 'extreme')).rejects.toBeTruthy();
    await expect(W.devs.A.svc.setSetting(CHAT, 'fast', 'on' as never)).rejects.toBeTruthy();
    expect(sides.B.modes[SESSION]?.effort).toBeUndefined();
  }, 120_000);
  it('a chat\'s values set before the Mesh knew about them are carried once at the next start, and never over a value the Mesh already has', async () => {
    await withChat();
    sides.A.modes[SESSION] = { effort: 'medium', fast: false };
    await W.devs.A.svc.setSetting(CHAT, 'effort', 'max');    // already in the Mesh: must win over A's older local value
    await W.stop('A'); await reboot('A');
    await W.until(async () => sides.B.modes[SESSION]?.fast === false, 'the missing value reaches B', 30_000);
    expect(sides.B.modes[SESSION]).toEqual({ effort: 'max', fast: false });
    expect(sides.A.modes[SESSION]).toEqual({ effort: 'max', fast: false });
  }, 180_000);
});

describe('the person\'s own text comes out of the Mesh exactly as it went in', () => {
  // joiner emoji, Arabic and Hebrew with direction marks, and runs of spaces: each is what a person really writes
  const TEXTS = ['👩\u200D💻 plans', 'مرحبا\u200F بالعالم 123', 'שלום\u200E עולם', 'a   b    c  d', 'line one\n\n  indented\tline'];
  const filesOf = (n: string): Record<string, string> => { const d = path.join(sides[n].personal, 'Tags'); return Object.fromEntries(fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => [f, fs.readFileSync(path.join(d, f), 'utf8')])); };
  it('tags and notes arrive unchanged on the other device, nothing is rewritten, and the next start adds no entry', async () => {
    await twoDevices();
    const labels = TEXTS.slice(0, 4);
    for (const l of labels) await as('A', () => sides.A.tags.create(l, 'tag-gray'));
    await W.until(async () => (await tagLabels('B')).length === labels.length, 'the tags reach B', 30_000);
    expect((await sides.B.tags.list()).map((t) => t.label).sort()).toEqual([...labels].sort());
    // a note with every kind of text
    const d = path.join(W.devs.A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${SESSION}.jsonl`), Buffer.concat([cc.user('plan', { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION })]));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => await W.devs.B.svc.knowsChat(CHAT), 'B knows the chat', 20_000);
    for (const n of ['A', 'B']) await sides[n].store.upsert({ id: SESSION, provider: 'claude', projectName: 'p', originalPath: '/p', title: 'plan', lastActive: new Date().toISOString() });
    const note = TEXTS.join('\n');
    await as('A', async () => { await sides.A.store.setNote('claude', SESSION, note); await W.devs.A.svc.setSetting(CHAT, 'note', note); });
    await W.until(async () => (await sides.B.store.get('claude', SESSION))?.note === note, 'the note reaches B', 30_000);
    expect((await sides.B.store.get('claude', SESSION))?.note).toBe(note);
    // both devices start again: no file is rewritten and no entry is added
    const before = { A: filesOf('A'), B: filesOf('B') }; 
    await W.stop('A'); await reboot('A'); await W.stop('B'); await reboot('B');
    await W.elapse?.(20_000);
    expect(filesOf('A')).toEqual(before.A); expect(filesOf('B')).toEqual(before.B);
    expect(sides.A.wrote).toBe(0); expect(sides.B.wrote).toBe(0);   // (each start makes a fresh side that counts what the import writes: nothing)
    expect((await sides.A.store.get('claude', SESSION))?.note).toBe(note);
  }, 300_000);
});

// files.md bug 3: pin, complete and tags used to be laid over the list only, so a device that started running the chat showed its own old record.
describe('pin, complete and tags are written into the chat\'s record', () => {
  const PLACED = '7d1b0c44-2a5e-4a1f-8a39-6b0e1f2c9d55';
  const flagsIn = async (n: string, id = SESSION): Promise<Record<string, boolean>> => Object.fromEntries(Object.entries((await sides[n].store.get('claude', id))?.flags ?? {}).map(([k, v]) => [k, v.value]));

  it('arrive in the other device\'s record, on and off, also the file the chat was placed in; a chat with no record gets none', async () => {
    await twoDevices();
    await sides.B.store.setTitle('claude', SESSION, 'Plans');
    placedHere[`B:${CHAT}`] = PLACED;
    const other = 'claude-code:2d9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f22';
    await W.devs.A.svc.flagChat(other, 'priority', true);
    for (const f of ['priority', 'complete', 'tag:tag_a']) await W.devs.A.svc.flagChat(CHAT, f, true);
    const hasAll = async (id?: string): Promise<boolean> => { const f = await flagsIn('B', id); return f.priority === true && f.complete === true && f['tag:tag_a'] === true; };
    await W.until(() => hasAll(), 'B records them', 30_000);
    await W.until(() => hasAll(PLACED), 'B records them on the placed file', 30_000);
    expect(await sides.B.store.get('claude', other.slice('claude-code:'.length))).toBeNull();
    await W.devs.A.svc.flagChat(CHAT, 'complete', false);
    await W.until(async () => (await flagsIn('B')).complete === false && (await flagsIn('B', PLACED)).complete === false, 'un-complete arrives', 30_000);
    expect((await flagsIn('B')).priority).toBe(true);
    delete placedHere[`B:${CHAT}`];
  }, 120_000);

  it('set while the other device was off are in its record after it starts', async () => {
    await twoDevices();
    await sides.B.store.setTitle('claude', SESSION, 'Plans');
    await W.stop('B');
    await W.devs.A.svc.flagChat(CHAT, 'tag:tag_b', true);
    await reboot('B');
    await W.until(async () => (await flagsIn('B'))['tag:tag_b'] === true, 'B records the tag', 60_000);
  }, 180_000);

  it('a pin or a tag this device had before the Mesh goes to the other device once', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    attach('A', A.svc); await sides.A.ready;
    await A.svc.flagChat(CHAT, 'seen', true);   // the Mesh knows the chat
    await sides.A.store.setFlag('claude', SESSION, 'priority', true); await sides.A.store.setFlag('claude', SESSION, 'tag:tag_c', true);
    attach('A', A.svc); await sides.A.ready;
    expect(await A.svc.flagsOf(CHAT)).toMatchObject({ priority: true, 'tag:tag_c': true });
  }, 180_000);
});

describe('effort and Fast chosen before the other devices knew the chat (files.md bug 7)', () => {
  it('are sent once the Mesh knows the chat, without a restart', async () => {
    await twoDevices();
    sides.A.modes[SESSION] = { effort: 'high', fast: true };   // as adoptChatModes leaves them: saved, never announced
    await W.devs.A.svc.flagChat(CHAT, 'seen', true);
    await W.until(() => sides.B.modes[SESSION]?.effort === 'high' && sides.B.modes[SESSION]?.fast === true, 'B has them', 30_000);
  }, 120_000);
});

describe('a newer value on this device is not undone by an older one from the Mesh', () => {
  it('a pin, a tag and a note changed here without the Mesh being told are kept and sent', async () => {
    await twoDevices();
    await sides.B.store.setTitle('claude', SESSION, 'Plans');
    await W.devs.A.svc.flagChat(CHAT, 'priority', true); await W.devs.A.svc.flagChat(CHAT, 'tag:tag_a', true); await W.devs.A.svc.setSetting(CHAT, 'note', 'old note');
    const rec = async () => (await sides.B.store.get('claude', SESSION))!;
    await W.until(async () => (await rec()).flags.priority?.value === true && (await rec()).flags['tag:tag_a']?.value === true && (await rec()).note === 'old note', 'B has them', 30_000);
    // the record keeps the time the value was set, not the time it arrived (else it would pass for newer than a later change made elsewhere)
    const t = await W.devs.B.svc.flagTimesOf(CHAT);
    expect(Date.parse((await rec()).flags.priority.updatedAt)).toBe(t.priority);
    const later = new Date(t.priority + 60_000).toISOString();
    await sides.B.store.setFlag('claude', SESSION, 'priority', false, later);
    await sides.B.store.setFlag('claude', SESSION, 'tag:tag_a', false, later);
    await sides.B.store.setNote('claude', SESSION, 'new note', later);
    await W.devs.A.svc.flagChat(CHAT, 'complete', true);   // something else changes: B looks at the chat again
    await W.until(async () => { const f = await W.devs.A.svc.flagsOf(CHAT); return f.priority === false && f['tag:tag_a'] === false && (await W.devs.A.svc.settingsOf(CHAT)).note === 'new note' && (await rec()).flags.complete?.value === true; }, 'the newer values reach A', 30_000);
    expect((await rec()).flags.priority.value).toBe(false); expect((await rec()).note).toBe('new note');
  }, 180_000);

  it('tags that arrived before the chat had a file here are written when the file appears', async () => {
    await twoDevices();
    const put = (dir: string, text: string): void => { const d = path.join(dir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${SESSION}.jsonl`), Buffer.concat([cc.user(text, { sessionId: SESSION }), cc.block('m1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()])); };
    put(W.devs.A.claudeDir, 'the chat, as A runs it'); await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => W.devs.A.svc.knowsChat(CHAT), 'A lists the chat', 30_000);
    await W.devs.A.svc.flagChat(CHAT, 'tag:tag_c', true);
    await W.until(async () => (await W.devs.B.svc.flagsOf(CHAT))['tag:tag_c'] === true, 'the tag reaches B', 30_000);
    await W.elapse(30_000, 5_000);
    expect(await sides.B.store.get('claude', SESSION)).toBeNull();
    put(W.devs.B.claudeDir, 'a different copy of it');   // (so B neither claims it nor writes anything about it)
    await W.devs.B.svc.chatFeedPoke();
    await W.until(async () => (await sides.B.store.get('claude', SESSION))?.flags['tag:tag_c']?.value === true, 'B records the tag', 30_000);
  }, 180_000);
});

describe('one chat keeps one name, note and tags, whatever id it runs under on a device', () => {
  // B placed the chat beside an older file, so it runs under PLACED there; A knows it by its own id
  const PLACED = '7f3d1b90-0a4e-4b8e-8d0c-5a9f2c6e1d44';
  const rec = (n: string, id: string, title = '') => sides[n].store.upsert({ id, provider: 'claude', projectName: 'p', originalPath: '/p', title, lastActive: new Date().toISOString() });
  async function moved(): Promise<void> {
    await twoDevices();
    await W.devs.A.svc.setSetting(CHAT, 'effort', 'high');   // the Mesh knows the chat
    await W.until(async () => W.devs.B.svc.knowsChat(CHAT), 'B knows the chat', 20_000);
    await rec('A', SESSION, 'plan'); await rec('B', SESSION, 'plan'); await rec('B', PLACED);
    placedHere[`B:${CHAT}`] = PLACED;
  }
  it('a note written on the other device reaches the record the chat runs under after a move', async () => {
    await moved();
    await W.devs.A.svc.setSetting(CHAT, 'note', 'from the desktop');
    await W.until(async () => (await sides.B.store.get('claude', PLACED))?.note === 'from the desktop', 'the placed record on B gets the note', 20_000);
    expect((await sides.B.store.get('claude', SESSION))?.note).toBe('from the desktop');
    expect(told.filter((t) => t.name === 'B' && t.what === 'notes').map((t) => t.detail)).toContainEqual({ sessionId: PLACED, note: 'from the desktop' });
  }, 120_000);
  it('a name given on one device is the name of every record of the chat on the other, and its open tabs are told', async () => {
    await moved();
    await W.devs.A.svc.renameChat(CHAT, 'Seed order');
    await W.until(async () => (await sides.B.naming.get('claude', PLACED))?.manual === 'Seed order', 'B takes the name under the id it runs', 20_000);
    expect((await sides.B.naming.get('claude', SESSION))?.manual).toBe('Seed order');
    expect((await sides.B.store.get('claude', PLACED))?.title).toBe('Seed order');
    expect(shown.filter((x) => x.name === 'B')).toContainEqual({ name: 'B', chat: CHAT, title: 'Seed order', renamed: true });
    expect(told.filter((t) => t.name === 'B' && t.what === 'names').map((t) => t.detail)).toContainEqual({ sessionId: PLACED, title: 'Seed order' });
    // a later rename wins everywhere
    await W.devs.B.svc.renameChat(CHAT, 'Seed order, spring');
    await W.until(async () => (await sides.A.naming.get('claude', SESSION))?.manual === 'Seed order, spring', 'A takes the later name', 20_000);
  }, 120_000);
  it('an open chat list is told the new name of a chat this device keeps no record of', async () => {
    await twoDevices();
    await W.devs.A.svc.setSetting(CHAT, 'effort', 'high');
    await W.until(async () => W.devs.B.svc.knowsChat(CHAT), 'B knows the chat', 20_000);
    await W.devs.A.svc.renameChat(CHAT, 'Seed order');
    await W.until(() => told.some((t) => t.name === 'B' && t.what === 'names'), 'B\'s screens are told', 20_000);
    expect(told.filter((t) => t.name === 'B' && t.what === 'names').map((t) => t.detail)).toEqual([{ sessionId: SESSION, title: 'Seed order' }]);
    expect(await sides.B.store.get('claude', SESSION)).toBeNull();
  }, 120_000);
  it('a chat placed under a new id starts with the name the chat already has, not the first words typed after the move', async () => {
    await moved();
    generated[CHAT] = 'Alpha reply';
    await W.devs.A.svc.setSetting(CHAT, 'fast', true);   // any news of the chat
    await W.until(async () => (await sides.B.store.get('claude', PLACED))?.title === 'Alpha reply', 'the placed record takes the chat\'s name', 20_000);
    expect((await sides.B.naming.get('claude', PLACED))?.manual).toBeFalsy();   // still an automatic name: a person's rename beats it
  }, 120_000);
});

describe('an automatic name', () => {
  // two-computer run: the running computer showed its own name for a new chat, every other computer showed Claude's. The app names a chat at its first message, before the Mesh has claimed it, and that name was dropped.
  it('given before the Mesh had claimed the chat is still the name the other device shows', async () => {
    await twoDevices();
    await sides.A.store.upsert({ id: SESSION, provider: 'claude', projectName: 'p', originalPath: '/p', title: 'Opening words', lastActive: new Date().toISOString() });
    await sides.A.naming.mutate('claude', SESSION, (cur) => ({ ...cur, auto: 'Opening words', autoAt: new Date().toISOString() }));
    await W.devs.A.svc.titleGenerated(CHAT, 'Opening words');   // what the app does as it names the chat: nothing is claimed yet
    const dir = path.join(W.devs.A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('first words', { sessionId: SESSION }), cc.block('n1', 'end_turn', 'text', { sessionId: SESSION })]));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => (await W.devs.B.svc.nameOfChat(CHAT))?.title === 'Opening words', 'B shows the name A shows', 30_000);
  }, 120_000);
});

describe('a chat with no message yet', () => {
  it('is not listed on the other device (on its own device it is not in the Resume list either)', async () => {
    await twoDevices();
    await W.devs.A.svc.setSetting(CHAT, 'effort', 'high');   // all the Mesh has of a new, empty chat
    await W.until(async () => W.devs.B.svc.knowsChat(CHAT), 'B hears of it', 20_000);
    const rows = await W.devs.B.svc.chatList();
    const facts = chatFacts(rows, { self: W.devs.B.svc.status().deviceId, online: new Set([W.devs.A.svc.status().deviceId]), names: new Map() });
    expect(facts).toEqual([]);
  }, 120_000);
});
