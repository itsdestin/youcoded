// "Delete this version" on a built-in chat: a file attached through the app's own path, a helper, and that helper's helper go with the version;
// the chat's own stay. Real MeshServices, synthetic lines, temporary folders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { Lineage } from '../../src/main/mesh/side-files/lineage';
import { SideFiles } from '../../src/main/mesh/side-files/sync';
import { refreshTurns, turnsPath } from '../../src/main/chatsearch-index/index-store';

let W: ReturnType<typeof serviceWorld>;
const temps: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true }); });

const ID = '7c1a9e40-2b3d-4c5e-8f60-9a1b2c3d4e5f';
const CHAT = `native:${ID}`;
const MARK = 'ZEBRAMARKER';
const SLUG = '-synthetic-project';
let n = 0;
const line = (type: string, data: object): Buffer => nl({ type, uuid: `n-${n++}`, timestamp: 1000 + n, data });
const head = (sessionId: string, more: object = {}): Buffer => nl({ v: 1, sessionId, cwd: '/synthetic/project', createdAt: 1, ...more });
const turn = (text: string, extra: Buffer[] = [], data: object = {}): Buffer[] => [line('user-message', { text, ...data }), ...extra, line('assistant-text', { text: `re ${text}` }), line('turn-complete', {})];
const call = (toolUseId: string): Buffer[] => [line('tool-use', { toolUseId, toolName: 'Task', toolInput: {} }), line('tool-result', { toolUseId, ok: true })];
const record = (childId: string, parentToolCallId: string, word = 'kept') => ({ childId, parentToolCallId, agentType: 'helper', title: 't', workDir: '/synthetic/project', description: word, rawReport: `${word} report words`, background: false, status: 'completed', startedAt: 1, delivered: true, owner: { pid: 1, instanceId: 'x' }, missedSteers: [] });

const folder = (dev: string): string => { const d = path.join(W.devs[dev].nativeDir, SLUG); fs.mkdirSync(path.join(d, 'specialist-reports'), { recursive: true }); return d; };
/** A helper of `parent`, started by `toolCall`: its transcript, report and (when it has one of its own) notes file. */
function helper(dev: string, parent: string, childId: string, toolCall: string, word: string, own: ReturnType<typeof record>[] = []): void {
  const d = folder(dev);
  fs.writeFileSync(path.join(d, `${childId}.jsonl`), Buffer.concat([head(childId, { parentSessionId: parent }), ...turn(`${word} helper work`, own.flatMap((r) => call(r.parentToolCallId)))]));
  fs.writeFileSync(path.join(d, 'specialist-reports', `${childId}.report.md`), `${word} report`);
  if (own.length) fs.writeFileSync(path.join(d, `${childId}.delegations.json`), JSON.stringify({ v: 1, delegations: own }));
}
const upload = (name: string, text: string): string => { const t = fs.mkdtempSync(path.join(os.tmpdir(), 'erase-upload-')); temps.push(t); const f = path.join(t, name); fs.writeFileSync(f, text); return f; };

function marked(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const f = path.join(e.parentPath, e.name);
    if (e.name.includes(MARK) || fs.readFileSync(f).includes(MARK)) out.push(path.relative(dir, f));
  }
  return out;
}
const named = (dir: string, part: string): boolean => fs.readdirSync(dir, { recursive: true }).map(String).some((f) => f.includes(part));

/** Holds the next preparing of the deleted photo, to send it on, where the photo's version is written down, until the delete has forgotten the photo: the order a busy computer can hit by itself. */
function holdSendUntilForgotten(): { holding: Promise<void>; written: Promise<void> } {
  const gate = (): { done: () => void; wait: Promise<void> } => { let done!: () => void; const wait = new Promise<void>((r) => { done = r; }); return { done, wait }; };
  const holding = gate(); const forgotten = gate(); const written = gate();
  const observe = Lineage.prototype.observe; const forget = SideFiles.prototype.forget;
  vi.spyOn(Lineage.prototype, 'observe').mockImplementation(async function (this: Lineage, chat, key, version) {
    if (!key.includes(MARK)) return observe.call(this, chat, key, version);
    holding.done(); await forgotten.wait;
    const past = await observe.call(this, chat, key, version); written.done(); return past;
  });
  vi.spyOn(SideFiles.prototype, 'forget').mockImplementation(async function (this: SideFiles, chat, keys, remove) { await forget.call(this, chat, keys, remove); forgotten.done(); });
  return { holding: holding.wait, written: written.wait };
}

describe('delete this version, built-in chat', () => {
  it.each([
    ['', false],
    [', also when its file was being sent on as it was deleted', true],
  ])('takes its attached file and helpers with it on every device, and leaves the chat’s own%s', async (_, sending) => {
    W = serviceWorld(['A', 'B']);
    // each device's chat search index and the older sync's backup copies of its chats
    const search = (d: string): string => path.join(W.dirs[d], 'chatsearch');
    const backups = (d: string): string => path.join(W.dirs[d], 'conversations');
    for (const d of ['A', 'B']) await W.boot(d, { fileQuietMs: 0, searchDir: search(d), transcriptCopies: async () => backups(d) });
    await W.devs.A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => ['A', 'B'].every((d) => W.devs[d].svc.status().rosterCount >= 3), 'both', 60_000);
    const A = W.devs.A; const B = W.devs.B;
    const row = async (d: string) => (await W.devs[d].svc.chats()).find((r) => r.chatId === CHAT);
    const shared = [head(ID), ...turn('shared question')];
    const mine = upload('1798000000000-main-photo.png', 'the main photo');
    const theirs = upload(`1798000000001-${MARK}-photo.png`, `${MARK} photo bytes`);

    const main = Buffer.concat([...shared, ...turn('main with a helper', call('call-main-0001'), { attachments: [mine] }), ...turn('main three'), ...turn('main four')]);
    fs.writeFileSync(path.join(folder('A'), `${ID}.jsonl`), main);
    fs.writeFileSync(path.join(folder('A'), `${ID}.delegations.json`), JSON.stringify({ v: 1, delegations: [record('child-main-0001', 'call-main-0001')] }));
    helper('A', ID, 'child-main-0001', 'call-main-0001', 'main');
    await A.svc.keepAttachments(CHAT, [mine]);
    await A.svc.chatFeedPoke();
    await W.until(async () => !!(await row('B')), 'B knows the chat', 60_000);

    fs.writeFileSync(path.join(folder('B'), `${ID}.jsonl`), Buffer.concat([...shared, ...turn(`${MARK} with a helper`, [...call('call-gone-0001'), ...call('call-fail-0001')], { attachments: [theirs] })]));
    fs.writeFileSync(path.join(folder('B'), `${ID}.delegations.json`), JSON.stringify({ v: 1, delegations: [record('child-gone-0001', 'call-gone-0001', MARK), record('child-failed-01', 'call-fail-0001', MARK)] }));
    helper('B', ID, 'child-gone-0001', 'call-gone-0001', MARK, [record('grand-gone-0001', 'call-inner-0001', MARK)]);
    helper('B', 'child-gone-0001', 'grand-gone-0001', 'call-inner-0001', MARK);
    const copy = path.join(backups('B'), 'native', 'transcripts', 'project');
    fs.mkdirSync(copy, { recursive: true });
    fs.copyFileSync(path.join(folder('B'), `${ID}.jsonl`), path.join(copy, `${ID}.jsonl`));
    fs.copyFileSync(path.join(folder('B'), `${ID}.jsonl`), path.join(copy, `${ID}.jsonl.diverged-1798000000000`));
    // and the older file a move sets aside
    fs.mkdirSync(path.join(W.dirs.B, 'mesh', 'replaced'), { recursive: true });
    fs.copyFileSync(path.join(folder('B'), `${ID}.jsonl`), path.join(W.dirs.B, 'mesh', 'replaced', `${ID}.0123456789abcdef.jsonl`));
    await refreshTurns({ dir: search('B'), provider: 'native', lane: 'native', conversations: [{ id: ID, transcriptPath: path.join(folder('B'), `${ID}.jsonl`) }] });
    expect(fs.readFileSync(turnsPath(search('B'), 'native'), 'utf8')).toContain(MARK);
    // (the search keeps what the assistant answered too, in a file of its own)
    const replies = () => refreshTurns({ dir: search('B'), provider: 'native', lane: 'native', replies: true, conversations: [{ id: ID, transcriptPath: path.join(folder('B'), `${ID}.jsonl`) }] });
    await replies();
    expect(fs.readFileSync(turnsPath(search('B'), 'native', true), 'utf8')).toContain(`re ${MARK}`);
    await B.svc.keepAttachments(CHAT, [theirs]);
    await B.svc.chatFeedPoke();
    await W.until(async () => (await row('A'))?.versions.length === 2, 'two versions', 120_000, 500);
    await W.until(() => ['child-gone-0001.jsonl', 'grand-gone-0001.jsonl', `${MARK}-photo`].every((p) => named(W.dirs.A, p)), 'A holds its helpers and photo', 180_000, 500);
    const r = (await row('A'))!;
    const version = r.versions.find((v) => v.version !== r.mainVersion)!.version;
    const late = sending ? holdSendUntilForgotten() : null;
    if (late) {
      // B's copy of the photo is out of the way while it asks, so it has to ask A for it; then it is put back
      const files = path.join(W.dirs.B, 'mesh', 'side', 'files');
      const own = path.join(files, fs.readdirSync(files, { recursive: true }).map(String).find((f) => f.endsWith(`${MARK}-photo.png`))!);
      const bytes = fs.readFileSync(own);
      // WHY asked again: a copy already on its way can land just after ours is taken away, and then B wants nothing. How a held send ends is not looked at (the delete drops prepared transfers)
      let answer = 'answered';
      for (let tries = 0; answer === 'answered' && tries < 10; tries++) {
        fs.rmSync(own, { force: true });
        answer = await W.during(Promise.race([late.holding.then(() => 'held'), B.svc.fetchSideFiles(CHAT, A.svc.status().deviceId).then(() => 'answered')]), 'A preparing the photo for B');
      }
      expect(answer).toBe('held');
      fs.writeFileSync(own, bytes);
    }
    expect(await A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await W.during(Promise.resolve(late?.written), 'the late note being written');
    try { await W.until(() => ['A', 'B'].every((d) => marked(W.dirs[d]).length === 0), 'gone', 180_000, 500); }
    catch (e) { throw new Error(`${String(e).slice(0, 200)}\n${['A', 'B'].map((d) => `${d}: ${marked(W.dirs[d]).join(' ')}`).join('\n')}`); }
    await W.elapse(60_000);
    // the helper's entry that stays is as it was, on the device that runs the chat
    expect(JSON.parse(fs.readFileSync(path.join(folder('A'), `${ID}.delegations.json`), 'utf8'))).toEqual({ v: 1, delegations: [record('child-main-0001', 'call-main-0001')] });
    // the next look at what is left indexes none of the deleted words
    await refreshTurns({ dir: search('B'), provider: 'native', lane: 'native', conversations: [{ id: ID, transcriptPath: path.join(folder('B'), `${ID}.jsonl`) }] });
    expect(fs.existsSync(turnsPath(search('B'), 'native')) ? fs.readFileSync(turnsPath(search('B'), 'native'), 'utf8') : '').not.toContain(MARK);
    expect(fs.readFileSync(turnsPath(search('B'), 'native'), 'utf8')).toContain('shared question');
    await replies();
    expect(fs.readFileSync(turnsPath(search('B'), 'native', true), 'utf8')).not.toContain(MARK);
    expect(fs.readFileSync(turnsPath(search('B'), 'native', true), 'utf8')).toContain('re shared question');
    for (const d of ['A', 'B']) {
      expect(named(W.dirs[d], 'gone-0001.jsonl'), d).toBe(false);
      expect((await row(d))!.versions.length, d).toBe(1);
    }
    expect(named(W.dirs.A, 'child-main-0001.jsonl')).toBe(true);
    expect(named(path.join(W.dirs.A, 'mesh', 'side'), 'main-photo.png')).toBe(true);
    expect(fs.readFileSync(path.join(folder('A'), `${ID}.jsonl`)).equals(main)).toBe(true);
    // the person's own attached files are never touched
    expect(fs.readFileSync(theirs, 'utf8')).toBe(`${MARK} photo bytes`);
  }, 600_000);
});
