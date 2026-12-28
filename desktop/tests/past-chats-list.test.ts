// The list of past chats a person can reopen (main side): one scan of the Claude Code transcript folder, the frozen name
// index, the synced Conversation Store and the native-session list, merged into rows. Replaces past-chats-list.test.ts,
// past-chats-list.test.ts and past-chats-list.test.ts. (The on-screen list is tests/reopen-a-chat.test.tsx.)
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createConversationStore } from '../src/main/conversations/conversation-store';
import { reconcile } from '../src/main/conversations/reconciler';
import { nativeStoreSlug, ccProjectSlug } from '../src/main/slug-encoding';
import { r1CwdForDir } from '../src/main/transcript-cwd';
// Static on purpose: these read no home-derived path, so they need none of the reset-and-reimport the list scan uses.
import {
  readSessionTranscriptMetaCached, __clearTranscriptMetaCacheForTests, extractStoreMeta, walkSlugParts, forwardResolveSlug,
} from '../src/main/session-browser';
import { SID_A, SID_B, jsonlLine, writeTranscript, writeRaw, nativeEntry, writeNativeTranscript } from './helpers/past-chats';

// The scan reads the Conversation Store through a dynamic import of the service singleton (null until the store starts).
// The module is mocked to a facade over these holders; store tests put a REAL store in `storeHolder`.
const storeHolder = vi.hoisted(() => ({ current: null as any }));
// Saved folders the mocked resolver matches against; empty means "original path only".
const savedHolder = vi.hoisted(() => ({ current: [] as Array<{ path: string }> }));
vi.mock('../src/main/conversations/service', async () => {
  // The REAL resolver, so the mock cannot drift from production.
  const { resolveLocalProject } = await import('../src/main/conversations/resolve-local-project');
  return {
    getConversationStore: () => storeHolder.current,
    buildLocalProjectResolver: () => async (rec: any) => resolveLocalProject(rec, new Map(), savedHolder.current),
  };
});

let home: string;
let origHomedir: typeof os.homedir;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-browser-'));
  origHomedir = os.homedir;
  (os as any).homedir = () => home;
  fs.mkdirSync(path.join(home, '.claude', 'topics'), { recursive: true });
  storeHolder.current = null;
  savedHolder.current = [];
});
afterEach(() => {
  (os as any).homedir = origHomedir;
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch {}
});

// The scan captures its folders from os.homedir() at module load: reset + re-import per call so the stub applies.
async function scan(activeIds?: Set<string>, nativeEntries?: any[], projectsDir?: string) {
  vi.resetModules();
  const mod = await import('../src/main/session-browser');
  return mod.listPastSessions(activeIds, nativeEntries as any, projectsDir);
}
const byId = (rows: any[], id: string) => rows.find((r) => r.sessionId === id);
const tx = (slug: string, sid: string, opts?: Parameters<typeof writeTranscript>[3]) => writeTranscript(home, slug, sid, opts);
const entry = (o?: Parameters<typeof nativeEntry>[1]) => nativeEntry(home, o);
const topicFile = (sid: string, text: string) => fs.writeFileSync(path.join(home, '.claude', 'topics', `topic-${sid}`), text);
/** The transcript-folder name of a project that exists here; a made-up name reads as a folder that is gone. */
function realSlug(name: string) {
  const dir = path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  return ccProjectSlug(dir);
}
function seedStore() {
  const store = createConversationStore(path.join(home, 'YouCoded', 'Personal', 'Conversations'));
  storeHolder.current = store;
  return store;
}
// A folder that does not exist on this device: the original path of a chat that only ran on another machine.
const absent = (name: string) => path.join(home, 'not-on-this-device', name);
const assistantLine = (uuid: string, ts: string, extra: Record<string, unknown> = {}) => ({
  type: 'assistant', uuid, timestamp: ts, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'x'.repeat(400) }], ...extra },
});

describe('a person scrolling their past Claude Code chats', () => {
  it('sees each chat named by topic file, then name index, then its first real question, else Untitled', async () => {
    tx('C--p-derived', 'derived');                                       // no topic anywhere
    tx('C--p-long', 'long', { firstUserText: 'x'.repeat(100) });          // one huge word cannot be cut at a space
    tx('C--p-topic', 'topic'); topicFile('topic', 'Spinner Regex Fix');
    tx('C--p-index', 'index');
    tx('C--p-placeholder', 'placeholder', { firstUserText: 'placeholder falls through' });
    topicFile('placeholder', 'Untitled');                                 // a placeholder file must not count as a name
    tx('C--p-newsession', 'newsession'); topicFile('newsession', 'New Session');
    tx('C--p-blocks', 'blocks', { firstUserText: [{ type: 'text', text: 'first block' }, { type: 'image' }, { type: 'text', text: 'second block' }] });
    fs.writeFileSync(path.join(home, '.claude', 'conversation-index.json'), JSON.stringify({
      version: 1,
      sessions: {
        index: { topic: ' Indexed Name ', lastActive: 'x' },
        newsession: { topic: 'Name From Index' },
        placeholder: { topic: 'Untitled' },
      },
    }));
    // A real question sitting behind injected command wrappers and blank turns.
    const wrapped = path.join(home, '.claude', 'projects', 'C--p-wrapped');
    fs.mkdirSync(wrapped, { recursive: true });
    fs.writeFileSync(path.join(wrapped, 'wrapped.jsonl'),
      jsonlLine({ type: 'user', uuid: 'u0', promptId: 'p0', timestamp: '2026-06-01T09:59:59Z', message: { content: '<command-name>/model</command-name>' } })
      + jsonlLine({ type: 'user', uuid: 'ub', promptId: 'pb', timestamp: '2026-06-01T09:59:59Z', message: { content: '   ' } })
      + jsonlLine({ type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-06-01T10:00:01Z', message: { content: 'real question about themes' } })
      + jsonlLine(assistantLine('a1', '2026-06-01T10:05:00Z')));
    // Nothing usable at all: meta-only, no timestamps. Name falls to Untitled, time to the file's own modified time.
    const mtime = new Date('2026-05-05T00:00:00Z');
    const bare = writeRaw(home, 'C--p-bare', 'bare', jsonlLine({ type: 'user', isMeta: true, uuid: 'm1', message: { content: 'z'.repeat(600) } }));
    fs.utimesSync(bare, mtime, mtime);

    const rows = await scan();
    const name = (id: string) => byId(rows, id).name;
    expect(name('derived')).toBe('help me fix the spinner regex in the attention…');   // cut back to a word boundary
    expect(name('long')).toBe('x'.repeat(48) + '…');                                    // hard-cut when no good boundary
    expect(name('topic')).toBe('Spinner Regex Fix');
    expect(name('index')).toBe('Indexed Name');
    expect(name('placeholder')).toBe('placeholder falls through');
    expect(name('newsession')).toBe('Name From Index');
    expect(name('blocks')).toBe('first block second block');
    expect(name('wrapped')).toBe('real question about themes');
    expect(name('bare')).toBe('Untitled');
    expect(byId(rows, 'bare').lastModified).toBe(mtime.getTime());
  });

  it('sees chats newest first by what was said, not by file dates a sync restore clobbered, with CRLF files read the same', async () => {
    const a = tx('C--proj-alpha', SID_A, { lastTimestamp: '2026-06-10T12:00:00Z' });
    const b = tx('C--proj-beta', SID_B, { lastTimestamp: '2026-06-01T12:00:00Z' });
    fs.utimesSync(a, new Date('2026-01-01'), new Date('2026-01-01'));   // older content, newer file date
    fs.utimesSync(b, new Date('2026-06-12'), new Date('2026-06-12'));
    writeRaw(home, 'C--proj-crlf', 'crlf', [
      JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-06-01T10:00:01Z', message: { content: 'crlf transcript question' } }),
      JSON.stringify(assistantLine('a1', '2026-06-03T10:05:00Z')),
    ].join('\r\n') + '\r\n');

    const rows = await scan();
    expect(rows.map((r: any) => r.sessionId)).toEqual([SID_A, 'crlf', SID_B]);
    expect(rows[0].lastModified).toBe(Date.parse('2026-06-10T12:00:00Z'));
    expect(byId(rows, 'crlf')).toMatchObject({ name: 'crlf transcript question', lastModified: Date.parse('2026-06-03T10:05:00Z') });
  });

  it('does not see stubs, running chats or the home-folder duplicate of a project chat; sees the longer project folder instead', async () => {
    writeRaw(home, 'C--home', SID_A, jsonlLine({ type: 'user', uuid: 'u', message: { content: 'tiny' } }));   // under 500 bytes
    tx('C--home-project-deep', SID_A);
    tx('C--home', 'dup'); tx('C--home-project-deep', 'dup');                                                 // same id twice
    tx('C--proj-beta', SID_B);
    const rows = await scan(new Set([SID_B]));
    expect(rows.map((r: any) => r.sessionId).sort()).toEqual([SID_A, 'dup'].sort());
    expect(byId(rows, 'dup').projectSlug).toBe('C--home-project-deep');
    expect(byId(rows, SID_A).projectSlug).toBe('C--home-project-deep');
  });

  it('sees the model last used, the git branch and flags from the frozen name index, ignoring Claude Code placeholders', async () => {
    const tool = (uuid: string, extra: Record<string, unknown> = {}) => ({ type: 'user', uuid, timestamp: '2026-06-01T10:06:00Z', message: { content: 'tool noise' }, ...extra });
    const synthetic = (uuid: string, ts: string) => assistantLine(uuid, ts, { model: '<synthetic>' });
    tx('C--p-m1', 'm1', { model: 'claude-sonnet-4-5-20250929', lastTimestamp: '2026-06-02T08:30:00Z' });
    tx('C--p-m2', 'm2', { model: 'claude-opus-4-7-20260115', trailing: [tool('t1'), tool('t2')] });   // tool traffic after the model
    tx('C--p-m3', 'm3');                                                                                 // older transcript: no model
    tx('C--p-m4', 'm4', { model: 'claude-opus-5', trailing: [synthetic('s1', '2026-06-03T09:15:00Z'), synthetic('s2', '2026-06-03T09:16:00Z')] });
    tx('C--p-m5', 'm5', { trailing: [synthetic('s1', '2026-06-03T09:15:00Z')] });                       // died on its first turn
    tx('C--p-b1', 'b1', { trailing: [tool('t1', { gitBranch: 'old-branch' }), tool('t2', { gitBranch: '12-login-fix' }), tool('t3')] });
    tx('C--p-b2', 'b2', { trailing: [tool('t1'), tool('t2', { gitBranch: '' })] });
    tx('C--p-b3', 'b3', { model: 'claude-opus-5', trailing: [tool('t1', { gitBranch: 'main' })] });
    tx('C--p-b4', 'b4', { trailing: [tool('t1', { gitBranch: 'b'.repeat(201) })] });                     // not a branch name
    for (const id of ['f1', 'f2', 'f3']) tx('C--p-' + id, id);
    fs.writeFileSync(path.join(home, '.claude', 'conversation-index.json'), JSON.stringify({
      version: 1,
      sessions: {
        f1: { flags: { priority: { value: true }, helpful: { value: true }, complete: { value: false } } },   // helpful is retired
        f2: { complete: true },                                                                                // old v1 shape
        f3: { flags: { helpful: { value: true } } },                                                           // nothing left once filtered
      },
    }));

    const rows = await scan();
    const model = (id: string) => byId(rows, id).lastUsedModel;
    expect(model('m1')).toMatchObject({ modelId: 'claude-sonnet-4-5-20250929', providerType: 'claude-code' });   // must never match a native catalog entry
    expect(byId(rows, 'm1').lastModified).toBe(Date.parse('2026-06-02T08:30:00Z'));
    expect(model('m2')?.modelId).toBe('claude-opus-4-7-20260115');
    expect(model('m3')).toBeUndefined();
    expect(model('m4')?.modelId).toBe('claude-opus-5');
    expect(byId(rows, 'm4').lastModified).toBe(Date.parse('2026-06-03T09:16:00Z'));   // placeholder lines still carry the time
    expect(model('m5')).toBeUndefined();
    expect(byId(rows, 'b1').branch).toBe('12-login-fix');
    expect(byId(rows, 'b2').branch).toBeUndefined();
    expect(byId(rows, 'b3')).toMatchObject({ branch: 'main', lastUsedModel: { modelId: 'claude-opus-5' }, lastModified: Date.parse('2026-06-01T10:06:00Z') });
    expect(byId(rows, 'b4').branch).toBeUndefined();
    expect(byId(rows, 'f1').flags).toEqual({ priority: true });
    expect(byId(rows, 'f2').flags).toEqual({ complete: true });
    expect(byId(rows, 'f3').flags).toBeUndefined();
    expect(byId(rows, 'm3').flags).toBeUndefined();
  });

  it('sees a folder on a missing projects directory as an empty list instead of an error', async () => {
    fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
    const readdir = vi.spyOn(fs.promises, 'readdir');
    try {
      expect(await scan()).toEqual([]);
      // A missing folder is an answer, not a fault to retry: asked once.
      expect(readdir.mock.calls.filter(([p]) => String(p) === path.join(home, '.claude', 'projects'))).toHaveLength(1);
    } finally { readdir.mockRestore(); }
  });
});

describe('a person with the synced Conversation Store', () => {
  it('sees a chat from another laptop with resume blocked, and its flags, device and start time', async () => {
    const store = seedStore();
    await store.upsert({ id: SID_A, provider: 'claude', projectName: 'remote-proj', originalPath: absent('remote-proj'), title: 'Remote Conversation', lastActive: '2026-06-20T10:00:00Z', device: 'other-laptop' });
    await store.setFlag('claude', SID_A, 'priority', true);
    const rec = await store.get('claude', SID_A);

    const rows = await scan();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: SID_A, name: 'Remote Conversation', lastModified: Date.parse('2026-06-20T10:00:00Z'), flags: { priority: true },
      device: 'other-laptop', provider: 'claude', missingProject: true, projectSlug: '', created: Date.parse(rec!.createdAt),
    });
  });

  it('sees one row when a record and a local transcript are the same chat: store wording and time, local folder', async () => {
    const store = seedStore();
    const slug = realSlug('alpha');
    tx(slug, SID_A, { firstUserText: 'the original local prompt', lastTimestamp: '2026-06-01T10:05:00Z' });
    await store.upsert({ id: SID_A, provider: 'claude', title: 'Store Title Wins', lastActive: '2026-06-25T00:00:00Z', device: 'phone' });
    const rows = await scan();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Store Title Wins', lastModified: Date.parse('2026-06-25T00:00:00Z'), device: 'phone', provider: 'claude', projectSlug: slug });
    expect(rows[0].missingProject).toBeUndefined();
    expect(Number.isFinite(rows[0].created)).toBe(true);
  });

  it('keeps a real derived name when the store only has the Untitled placeholder', async () => {
    const store = seedStore();
    tx('C--proj-alpha', SID_A, { firstUserText: 'derived name beats the placeholder' });
    await store.upsert({ id: SID_A, provider: 'claude', title: 'Untitled', lastActive: '2026-06-26T00:00:00Z', device: 'old-client' });
    expect((await scan())[0].name).toBe('derived name beats the placeholder');
  });

  it('sees a legacy chat untouched when there is no store, with none of the store-only fields', async () => {
    const slug = realSlug('alpha');
    const file = tx(slug, SID_A, { firstUserText: 'legacy only conversation', lastTimestamp: '2026-06-08T09:00:00Z' });
    const rows = await scan();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: SID_A, name: 'legacy only conversation', projectSlug: slug, lastModified: Date.parse('2026-06-08T09:00:00Z'), size: fs.statSync(file).size });
    for (const k of ['device', 'provider', 'missingProject', 'created', 'tags', 'note']) expect((rows[0] as any)[k]).toBeUndefined();
  });

  it('sees the chats newest first across both sources, and never a chat that is running right now', async () => {
    const store = seedStore();
    tx('C--proj-beta', SID_B, { lastTimestamp: '2026-06-01T00:00:00Z' });
    await store.upsert({ id: SID_A, provider: 'claude', projectName: 'remote-proj', originalPath: absent('remote-proj'), title: 'Newer Remote', lastActive: '2026-06-30T00:00:00Z', device: 'other-laptop' });
    await store.upsert({ id: 'live', provider: 'claude', projectName: 'p', originalPath: absent('p'), title: 'Running', lastActive: '2026-06-28T00:00:00Z', device: 'this-machine' });
    // A running chat gains a record within seconds; listing it would offer a second resume on a file still being written.
    expect((await scan(new Set(['live']))).map((r: any) => r.sessionId)).toEqual([SID_A, SID_B]);
  });

  it('sees the model recorded in the store win over the transcript, but never a Claude Code placeholder', async () => {
    const store = seedStore();
    tx('C--proj-alpha', SID_A, { model: 'claude-opus-5' });
    tx('C--proj-beta', SID_B, { model: 'claude-opus-5' });
    const base = { provider: 'claude' as const, projectName: 'p', originalPath: path.join(home, 'p'), lastActive: '2026-06-20T10:00:00Z' };
    await store.upsert({ ...base, id: SID_A, title: 'Poisoned', lastUsedModel: { modelId: '<synthetic>', providerType: 'claude-code', providerLabel: 'x' } } as any);
    await store.upsert({ ...base, id: SID_B, title: 'Clean', lastUsedModel: { modelId: 'claude-fable-5', providerType: 'claude-code', providerLabel: 'x' } } as any);
    const rows = await scan();
    expect(byId(rows, SID_A).lastUsedModel?.modelId).toBe('claude-opus-5');
    expect(byId(rows, SID_B).lastUsedModel?.modelId).toBe('claude-fable-5');
  });

  it('sees "not synced yet" for a local folder whose transcript has not arrived, and a local folder found by name across operating systems', async () => {
    const store = seedStore();
    const here = path.join(home, 'local-proj'); fs.mkdirSync(here, { recursive: true });
    await store.upsert({ id: SID_A, provider: 'claude', projectName: 'local-proj', originalPath: here, title: 'Folder Here', lastActive: '2026-06-22T00:00:00Z', device: 'other-laptop' });
    // The other device's path (a Linux /home/... on the real machine) does not exist here; THIS device's copy matches by name.
    const mine = path.join(home, 'youcoded-dev'); fs.mkdirSync(mine, { recursive: true });
    savedHolder.current = [{ path: mine }];
    await store.upsert({ id: SID_B, provider: 'claude', projectName: 'youcoded-dev', originalPath: absent('youcoded-dev'), title: 'Cross Device', lastActive: '2026-07-12T10:43:00Z', device: 'z13' });
    const rows = await scan();
    expect(byId(rows, SID_A)).toMatchObject({ notSyncedYet: true });
    expect(byId(rows, SID_A).missingProject).toBeUndefined();
    expect(byId(rows, SID_B)).toMatchObject({ notSyncedYet: true, projectPath: mine });   // never the foreign path, which spawned a blank chat
    expect(byId(rows, SID_B).missingProject).toBeUndefined();
  });

  it('points resume at this device\'s folder when the store knows it and that folder holds the transcript, else keeps the scanned one', async () => {
    const store = seedStore();
    const mine = path.join(home, 'youcoded-dev'); fs.mkdirSync(mine, { recursive: true });
    savedHolder.current = [{ path: mine }];
    tx(ccProjectSlug(mine), SID_A);                       // transcript lives in the folder the store resolves to
    tx('C--other-place', SID_B);                          // resolves to a folder with no transcript
    for (const id of [SID_A, SID_B]) await store.upsert({ id, provider: 'claude', projectName: 'youcoded-dev', originalPath: absent('youcoded-dev'), title: 't', lastActive: '2026-07-12T00:00:00Z', device: 'z13' });
    const rows = await scan();
    expect(byId(rows, SID_A)).toMatchObject({ projectPath: mine, projectSlug: ccProjectSlug(mine) });
    expect(byId(rows, SID_B).projectSlug).toBe('C--other-place');
  });

  it('sees no row for a record that names no folder and no transcript (a pin or name alone is not a chat to reopen)', async () => {
    const store = seedStore();
    await store.setFlag('claude', SID_A, 'complete', false);
    await store.setTitle('claude', SID_A, 'Reply with only: WEATHER');
    expect(await scan()).toEqual([]);
  });
  it('still sees the legacy list when the store cannot be read', async () => {
    storeHolder.current = { list: () => Promise.reject(new Error('store dir unreadable')) };
    tx('C--proj-alpha', SID_A, { firstUserText: 'survives a broken store read' });
    const rows = await scan(undefined, [entry({ sessionId: 'n1', title: 'Survives Too' })]);
    expect(rows.map((r: any) => r.name).sort()).toEqual(['Survives Too', 'survives a broken store read']);
  });

  it('turns store flags into reserved flags plus a tag list and note, dropping retired and switched-off ones', () => {
    const on = { value: true, updatedAt: 'x' };
    expect(extractStoreMeta({ flags: { priority: on, helpful: on, 'tag:tag_1': on, 'tag:tag_2': { value: false, updatedAt: 'x' }, complete: { value: false, updatedAt: 'x' } }, note: 'left off' } as any))
      .toEqual({ flags: { priority: true }, tags: ['tag_1'], note: 'left off' });
    expect(extractStoreMeta({ flags: { complete: on } } as any)).toEqual({ flags: { complete: true }, tags: [] });
  });
});

describe('a person with native chats in the list', () => {
  it('sees bare native rows with the right name, skipping any that is running', async () => {
    const rows = await scan(new Set(['live']), [entry({ sessionId: 'n1', title: 'Native Chat' }), entry({ sessionId: 'n2' }), entry({ sessionId: 'live' })]);
    expect(rows.map((r: any) => r.sessionId).sort()).toEqual(['n1', 'n2']);
    expect(byId(rows, 'n1')).toMatchObject({ provider: 'native', name: 'Native Chat', harnessId: 'assistant' });
    expect(byId(rows, 'n2').name).toBe('Untitled');
  });

  it('sees a native row enriched with its record (tags, note, flags, device, model, title) but not by the Untitled placeholder', async () => {
    const store = seedStore();
    fs.mkdirSync(path.join(home, 'native-proj'));
    await store.upsert({ id: 'n3', provider: 'native', projectName: 'native-proj', originalPath: path.join(home, 'native-proj'), title: 'Native Store Title', lastActive: '2026-07-01T00:00:00Z', device: 'phone', lastUsedModel: { modelId: 'gpt-5', providerType: 'openrouter', providerLabel: 'OpenRouter' } });
    await store.setFlag('native', 'n3', 'priority', true);
    await store.setFlag('native', 'n3', 'tag:tag_1', true);
    await store.setNote('native', 'n3', 'left off here');
    await store.upsert({ id: 'n3b', provider: 'native', title: 'Untitled', lastActive: '2026-07-01T00:00:00Z', device: 'phone' });
    const rows = await scan(undefined, [entry({ sessionId: 'n3', title: 'Header Title' }), entry({ sessionId: 'n3b', title: 'Real Header Title' })]);
    expect(rows).toHaveLength(2);
    expect(byId(rows, 'n3')).toMatchObject({ name: 'Native Store Title', device: 'phone', flags: { priority: true }, tags: ['tag_1'], note: 'left off here', provider: 'native', lastUsedModel: { modelId: 'gpt-5' } });
    expect(byId(rows, 'n3').missingProject).toBeUndefined();
    expect(byId(rows, 'n3b').name).toBe('Real Header Title');
  });

  it('sees a record-only native chat blocked: folder missing, or folder here and checked at the native transcript location', async () => {
    const store = seedStore();
    const here = path.join(home, 'native-local-proj'); fs.mkdirSync(here, { recursive: true });
    const arrived = path.join(home, 'native-local-proj-2'); fs.mkdirSync(arrived, { recursive: true });
    const rec = (id: string, p: string, name: string) => store.upsert({ id, provider: 'native', projectName: name, originalPath: p, title: name, lastActive: '2026-07-05T00:00:00Z', device: 'other-device' });
    await rec('n4', absent('native-proj-foreign'), 'native-proj-foreign');
    await rec('n5', here, 'native-local-proj');                // no transcript anywhere
    await rec('n6', arrived, 'native-local-proj-2');
    writeNativeTranscript(home, arrived, 'n6');                // only the native location counts
    const rows = await scan();
    expect(byId(rows, 'n4')).toMatchObject({ provider: 'native', missingProject: true, projectSlug: '' });
    expect(byId(rows, 'n5').notSyncedYet).toBe(true);
    expect(byId(rows, 'n5').missingProject).toBeUndefined();
    expect(byId(rows, 'n6').notSyncedYet).toBeUndefined();
    expect(byId(rows, 'n6')).toMatchObject({ projectSlug: nativeStoreSlug(arrived), projectPath: arrived });
  });

  it('sees a stale native folder replaced by the saved folder that holds the transcript, across devices', async () => {
    const store = seedStore();
    const resolved = path.join(home, 'native-resolved-proj'); fs.mkdirSync(resolved, { recursive: true });
    writeNativeTranscript(home, resolved, 'n7');
    savedHolder.current = [{ path: resolved }];
    await store.upsert({ id: 'n7', provider: 'native', projectName: 'native-resolved-proj', originalPath: absent('native-resolved-proj'), title: 'Cross Device Native', lastActive: '2026-07-08T00:00:00Z', device: 'other-device' });
    const rows = await scan(undefined, [entry({ sessionId: 'n7', cwd: path.join(home, 'stale-legacy-cwd') })]);
    expect(byId(rows, 'n7')).toMatchObject({ projectPath: resolved, projectSlug: nativeStoreSlug(resolved) });
  });
});

describe('a person with Antigravity chats in the list', () => {
  it('sees the chats from our own lane newest first, tagged antigravity, and not the one that is open', async () => {
    vi.resetModules();
    const mod = await import('../src/main/session-browser');
    const agyEntry = (sessionId: string, mtimeMs: number, title?: string) => ({
      v: 1 as const, provider: 'antigravity' as const, sessionId, acpSessionId: 'S', cwd: '/work/proj', createdAt: 1, ...(title ? { title } : {}),
      mtimeMs, sizeBytes: 10, path: path.join(home, '.youcoded', 'antigravity-sessions', 'slug', `${sessionId}.jsonl`),
    });
    const rows = await mod.listPastSessions(new Set(['open-one']), [], undefined, [agyEntry('old', 1000, 'Old chat'), agyEntry('new', 2000), agyEntry('open-one', 3000)]);
    const agy = rows.filter((r) => r.provider === 'antigravity');
    expect(agy.map((r) => r.sessionId)).toEqual(['new', 'old']);
    expect(agy.map((r) => r.name)).toEqual(['Untitled', 'Old chat']);
    expect(agy[0]).toMatchObject({ projectPath: '/work/proj', projectSlug: 'slug' });
  });

  it('sees no row for a chat that lives on another computer, and keeps the one whose file is here', async () => {
    const store = seedStore();
    const cwd = path.join(home, 'proj'); fs.mkdirSync(cwd);
    for (const [id, provider] of [['agy-elsewhere', 'antigravity'], ['agy-here', 'antigravity'], ['native-elsewhere', 'native']] as const) {
      await store.upsert({ id, provider, projectName: 'proj', originalPath: cwd, lastActive: '2026-12-01T00:00:00.000Z', device: 'd', transcriptRef: `${provider}/transcripts/proj/${id}.jsonl` });
    }
    await store.setTitle('antigravity', 'agy-here', 'Kept name');
    const lane = path.join(home, '.youcoded', 'antigravity-sessions', nativeStoreSlug(cwd));
    fs.mkdirSync(lane, { recursive: true });
    fs.writeFileSync(path.join(lane, 'agy-here.jsonl'), '{}\n');
    const rows = await scan();
    expect(rows.map((r: any) => r.sessionId).sort()).toEqual(['agy-here', 'native-elsewhere']);
    expect(byId(rows, 'agy-here').name).toBe('Kept name');
  });
});

describe('a past chat whose folder is gone from this computer', () => {
  it('is marked so it is not offered for Resume, while one whose folder is here is not', async () => {
    const here = path.join(home, 'kept-proj'); fs.mkdirSync(here, { recursive: true });
    writeNativeTranscript(home, here, SID_A);
    const rows = await scan(undefined, [entry({ sessionId: SID_A, cwd: here }), entry({ sessionId: SID_B, cwd: path.join(home, 'moved-away') })]);
    expect(byId(rows, SID_A).missingProject).toBeFalsy();
    expect(byId(rows, SID_B)).toMatchObject({ missingProject: true, folderGone: true });
  });
});

describe('opening the list again and again stays cheap', () => {
  let dir: string;
  beforeEach(() => { __clearTranscriptMetaCacheForTests(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmc-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });
  const first = (p: string, text: string) =>
    fs.writeFileSync(p, jsonlLine({ type: 'user', promptId: 'p1', timestamp: '2026-09-18T00:00:00Z', message: { role: 'user', content: text } }) + 'x'.repeat(600));

  it('reads an unchanged transcript once, re-reads a changed one, shares a simultaneous read and never keeps a failed one', async () => {
    const p = path.join(dir, 'a.jsonl'); first(p, 'hello');
    const st = fs.statSync(p);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const reads = () => open.mock.calls.filter((c) => c[0] === p).length;
      const [a, b] = await Promise.all([readSessionTranscriptMetaCached(p, st, true), readSessionTranscriptMetaCached(p, st, true)]);
      expect(b).toBe(a);                                              // simultaneous scans share one read
      expect(await readSessionTranscriptMetaCached(p, st, true)).toBe(a);
      expect(await readSessionTranscriptMetaCached(p, st, false)).toBe(a);   // a titled answer serves an untitled ask
      expect(reads()).toBe(1);
      first(p, 'a different and longer first message');
      const c = await readSessionTranscriptMetaCached(p, { ...fs.statSync(p) }, true);
      expect(c).not.toBe(a);
      const changedMtime = await readSessionTranscriptMetaCached(p, { size: st.size + 1, mtimeMs: st.mtimeMs }, true);
      expect(changedMtime).not.toBe(c);                               // a size change alone also re-reads
      const sameSizeNewTime = await readSessionTranscriptMetaCached(p, { size: st.size + 1, mtimeMs: st.mtimeMs + 5 }, true);
      expect(sameSizeNewTime).not.toBe(changedMtime);                 // and so does a time change alone
      // An answer without titles cannot serve a request that wants one.
      const q = path.join(dir, 'q.jsonl'); first(q, 'quiet');
      const noTitle = await readSessionTranscriptMetaCached(q, fs.statSync(q), false);
      expect(noTitle.fallbackTitle).toBeNull();
      // A read that found a time but no title (titles not asked for) is a real answer, so it is kept, not re-read.
      expect(await readSessionTranscriptMetaCached(q, fs.statSync(q), false)).toBe(noTitle);
      expect((await readSessionTranscriptMetaCached(q, fs.statSync(q), true)).fallbackTitle).toBe('quiet');
    } finally { open.mockRestore(); }
    const gone = path.join(dir, 'gone.jsonl');
    const fake = { size: 900, mtimeMs: 1 };
    expect((await readSessionTranscriptMetaCached(gone, fake, true)).lastTimestampMs).toBeNull();   // file absent: all nulls
    first(gone, 'now it exists');
    expect((await readSessionTranscriptMetaCached(gone, fake, true)).lastTimestampMs).not.toBeNull();   // SAME stat on purpose
  });

  it('works out an unmatchable project folder once, not on every open, and again once the folder changes', async () => {
    const dirSlug = path.join(home, '.claude', 'projects', '-odd-folder');
    fs.mkdirSync(dirSlug, { recursive: true });
    const file = path.join(dirSlug, `${SID_A}.jsonl`);
    // Its recorded folder re-slugs to something else, so the quick check misses and the full read of every transcript runs.
    const body = jsonlLine({ type: 'user', uuid: 'u1', promptId: 'p1', cwd: '/somewhere/else', timestamp: '2026-06-01T10:00:01Z', message: { content: 'hello there, a real opening prompt' } })
      + jsonlLine({ type: 'assistant', uuid: 'a1', timestamp: '2026-06-01T10:00:02Z', message: { content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' } }) + 'x'.repeat(600) + '\n';
    fs.writeFileSync(file, body);
    vi.resetModules();
    const mod = await import('../src/main/session-browser');
    const readFile = vi.spyOn(fs.promises, 'readFile');
    try {
      const fullReads = () => readFile.mock.calls.filter(([p]) => String(p) === file).length;
      await mod.listPastSessions();
      const afterFirst = fullReads();
      expect(afterFirst).toBeGreaterThan(0);                  // non-vacuous: the full read really ran
      await mod.listPastSessions();
      expect(fullReads()).toBe(afterFirst);                   // remembered
      // A new transcript lands: the folder's own modified time changes. Set it explicitly so the test needs no sleep.
      fs.writeFileSync(path.join(dirSlug, `${SID_B}.jsonl`), body);
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(dirSlug, later, later);
      await mod.listPastSessions();
      expect(fullReads()).toBeGreaterThan(afterFirst);
    } finally { readFile.mockRestore(); }
  });
  describe('file calls per scan', () => {
    async function seeded() {
      const store = seedStore();
      const cwd = path.join(home, 'proj'); fs.mkdirSync(cwd, { recursive: true });
      tx(ccProjectSlug(cwd), SID_A);
      writeNativeTranscript(home, cwd, SID_B);
      for (const [id, provider] of [[SID_A, 'claude'], [SID_B, 'native']] as const) {
        await store.upsert({ id, provider, projectName: 'proj', originalPath: cwd, title: `T ${provider}`, lastActive: '2026-06-20T10:00:00Z' } as any);
      }
      vi.resetModules();
      return { mod: await import('../src/main/session-browser'), cwd };
    }

    it('asks the disk nothing more about transcripts it has just listed, or topic files that are not there', async () => {
      const { mod, cwd } = await seeded();
      const access = vi.spyOn(fs.promises, 'access');
      const readFile = vi.spyOn(fs.promises, 'readFile');
      try {
        const rows = await mod.listPastSessions(undefined, [entry({ sessionId: SID_B, cwd })]);
        expect(rows.map((r) => [r.sessionId, r.notSyncedYet ?? false]).sort()).toEqual([[SID_A, false], [SID_B, false]]);
        expect(access.mock.calls.filter((c) => String(c[0]).endsWith('.jsonl'))).toHaveLength(0);
        expect(readFile.mock.calls.filter((c) => path.basename(String(c[0])).startsWith('topic-'))).toHaveLength(0);
      } finally { access.mockRestore(); readFile.mockRestore(); }
    });

    it('shares one whole-list scan between callers that ask at the same moment', async () => {
      const { mod } = await seeded();
      const readdir = vi.spyOn(fs.promises, 'readdir');
      const projects = path.join(home, '.claude', 'projects');
      try {
        const [a, b] = await Promise.all([mod.listPastSessions(), mod.listPastSessions()]);
        expect(b).toBe(a);
        expect(readdir.mock.calls.filter((c) => String(c[0]) === projects)).toHaveLength(1);
        expect(await mod.listPastSessions()).not.toBe(a);
      } finally { readdir.mockRestore(); }
    });
  });

});

describe('finding the real folder behind a project slug', () => {
  const tmpdir = (p: string) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  // The forward walk lists REAL directories, so it can only match canonical paths (macOS tmp is a symlink; Windows may use
  // 8.3 names). Derive its root override from the same canonical value, per platform.
  const roots = (real: string) => process.platform === 'win32' ? { winRoot: path.parse(real).root } : { posixRoot: '/' };

  it('prefers the longest real folder name, nests when no hyphenated form exists, and guesses when nothing exists', async () => {
    const base = tmpdir('slug-');
    fs.mkdirSync(path.join(base, 'youcoded')); fs.mkdirSync(path.join(base, 'youcoded-dev'));       // stray sibling plus the real one
    expect(await walkSlugParts(base, ['youcoded', 'dev'])).toBe(path.join(base, 'youcoded-dev'));
    fs.mkdirSync(path.join(base, 'proj', 'sub'), { recursive: true });
    expect(await walkSlugParts(base, ['proj', 'sub'])).toBe(path.join(base, 'proj', 'sub'));
    fs.mkdirSync(path.join(base, 'a', 'b', 'my-project'), { recursive: true }); fs.mkdirSync(path.join(base, 'a', 'b', 'my'));
    expect(await walkSlugParts(base, ['a', 'b', 'my', 'project'])).toBe(path.join(base, 'a', 'b', 'my-project'));
    expect(await walkSlugParts(path.join(base, 'ghost'), ['a', 'b'])).toBe(path.join(base, 'ghost', 'a-b'));
    fs.mkdirSync(path.join(base, 'file-here')); fs.writeFileSync(path.join(base, 'file-here2'), 'x');
    expect(await walkSlugParts(base, ['file', 'here2'])).toBe(path.join(base, 'file-here2'));   // a plain file is not a folder: guess
  });

  it('walks forward through punctuated names, backtracks off dead ends, and declines a capped slug', async () => {
    const punct = path.join(tmpdir('inv-'), 'PAF 574 - Diversity, Ethics, & Public Change');
    fs.mkdirSync(punct, { recursive: true });
    expect(await forwardResolveSlug(ccProjectSlug(punct), roots(punct))).toBe(punct);

    const r1 = tmpdir('inv-');
    fs.mkdirSync(path.join(r1, 'a', 'x'), { recursive: true });
    const hyph = path.join(r1, 'a-b', 'x'); fs.mkdirSync(hyph, { recursive: true });
    expect(await forwardResolveSlug(ccProjectSlug(hyph), roots(hyph))).toBe(hyph);

    // The decoy 'a-b' has the longer name so it is tried first, dead-ends, and only unwinding reaches the real 'a/b-c'.
    const r2 = tmpdir('inv-');
    fs.mkdirSync(path.join(r2, 'a-b', 'zzz'), { recursive: true });
    const real = path.join(r2, 'a', 'b-c'); fs.mkdirSync(real, { recursive: true });
    expect(await forwardResolveSlug(ccProjectSlug(real), roots(real))).toBe(real);

    // A slug that names no real folder, or one that is not a slug at all, gives no answer rather than a guess.
    expect(await forwardResolveSlug(ccProjectSlug(path.join(r2, 'nothing-here')), roots(real))).toBeNull();
    expect(await forwardResolveSlug('not-a-slug')).toBeNull();

    const capped = ccProjectSlug('/x/' + 'b'.repeat(300));
    expect(capped.length).toBeGreaterThan(200);
    expect(await forwardResolveSlug(capped, { posixRoot: '/' })).toBeNull();
  });

  it('recovers an over-long project folder from the folder its own transcript recorded', async () => {
    const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'projs-'));
    const long = '/x/' + 'b'.repeat(300);
    const dir = path.join(projects, ccProjectSlug(long));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 's.jsonl'), JSON.stringify({ type: 'user', cwd: long }) + '\n');
    // Pinned to linux: the recorded folder is a POSIX path.
    expect(await r1CwdForDir(dir, 'linux')).toBe(long);
  });
});

describe('a chat run by a helper agent', () => {
  const ID = 'a3f2aaaa-0000-4000-8000-000000000000';
  const SLUG = '-home-destin-youcoded';
  const FX = path.join(__dirname, 'fixtures', 'chatsearch');
  function projectsWithSubagent() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-subagent-'));
    fs.mkdirSync(path.join(dir, SLUG, ID, 'subagents'), { recursive: true });
    fs.copyFileSync(path.join(FX, 'claude-session.jsonl'), path.join(dir, SLUG, `${ID}.jsonl`));
    fs.copyFileSync(path.join(FX, 'subagent.jsonl'), path.join(dir, SLUG, ID, 'subagents', 'agent-1.jsonl'));
    return dir;
  }

  it('is never offered as a chat to reopen, by the list or by the background recorder', async () => {
    const dir = projectsWithSubagent();
    // Positive control: the helper's file is really there, so "nothing listed" proves something.
    expect(fs.existsSync(path.join(dir, SLUG, ID, 'subagents', 'agent-1.jsonl'))).toBe(true);
    expect((await scan(undefined, [], dir)).map((s: any) => s.sessionId)).toEqual([ID]);

    const recorded: string[] = [];
    const store = { list: async () => [], upsert: async (rec: { id: string }) => { recorded.push(rec.id); return rec; } } as unknown as Parameters<typeof reconcile>[0]['store'];
    await reconcile({ projectsDir: dir, topicsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cs-topics-')), store, device: 'test', mirror: () => {} });
    expect(recorded).toEqual([ID]);
  });
});
