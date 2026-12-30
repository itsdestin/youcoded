// "Delete this version": the words of the deleted version are gone from every device's disk, the chat is untouched, and a kill part way finishes
// later. Real MeshServices, synthetic lines, temporary folders.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { sideChatDir } from '../../src/main/mesh/old-chats-size';
import { chatFacts } from '../../src/main/mesh/chat-facts';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const CHAT = `claude-code:${ID}`;
const MARK = 'ZEBRAMARKER';
const AGENT = 'a1b2c3d4e5f60718';
const user = (u: string, text: string, more: object = {}): Buffer => nl({ type: 'user', uuid: u, sessionId: ID, cwd: '/synthetic/project', message: { role: 'user', content: text }, ...more });
const answer = (u: string, text: string): Buffer => nl({ type: 'assistant', uuid: u, sessionId: ID, message: { id: `m-${u}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const turn = (u: string, text: string): Buffer[] => [user(`u-${u}`, text), answer(`a-${u}`, `re ${text}`)];
const SHARED = turn('1', 'shared question');
const MAIN = [...SHARED, ...turn('2', 'main two'), ...turn('3', 'main three'), ...turn('4', 'main four')];
const OTHER = [...SHARED, user('u-x', `${MARK} secret, see /tmp/nowhere/${MARK}.png`, { toolUseResult: { agentId: AGENT } }), answer('a-x', `${MARK} reply`)];

const fileIn = (home: string, folder = '-synthetic-project'): string => { const d = path.join(home, '.claude', 'projects', folder); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${ID}.jsonl`); };
const helperIn = (home: string, folder = '-synthetic-project'): string => { const d = path.join(home, '.claude', 'projects', folder, ID, 'subagents'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `agent-${AGENT}.jsonl`); };
/** Every file under a device's folder that holds the marker, or has it in its name. */
function marked(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const f = path.join(e.parentPath, e.name);
    if (e.name.includes(MARK) || fs.readFileSync(f).includes(MARK)) out.push(path.relative(dir, f));
  }
  return out;
}

async function world(names: string[], extra: Record<string, object> = {}) {
  W = serviceWorld(names);
  const roots = (n: string) => ({ chatRoots: [{ runtime: 'claude-code' as const, dir: path.join(W.dirs[n], 'home', '.claude', 'projects') }], chatInUse: () => false, fileQuietMs: 0, ...extra[n] });
  for (const n of names) await W.boot(n, roots(n));
  await W.devs[names[0]].svc.createSet();
  for (const n of names.slice(1)) await W.pair(names[0], n);
  await W.until(() => names.every((n) => W.devs[n].svc.status().rosterCount >= names.length + 1), 'all know all', 60_000);
  return roots;
}
const row = async (n: string) => (await W.devs[n].svc.chats()).find((r) => r.chatId === CHAT);
/** A runs the chat; B holds another continuation of it. */
async function twoVersions(names: string[]) {
  const A = W.devs.A; const B = W.devs.B;
  fs.writeFileSync(fileIn(A.home), Buffer.concat(MAIN));
  await A.svc.chatFeedPoke();
  await W.until(async () => !!(await row('B')), 'B knows the chat', 60_000);
  fs.writeFileSync(fileIn(B.home), Buffer.concat(OTHER));
  fs.writeFileSync(helperIn(B.home), nl({ type: 'user', uuid: 'h1', message: { role: 'user', content: `${MARK} helper work` } }));
  await B.svc.chatFeedPoke();
  await W.until(async () => (await Promise.all(names.map(row))).every((r) => r?.versions.length === 2 && r.versions.every((v) => v.lines === (v.version === r.mainVersion ? 8 : 4))), 'every device holds both', 90_000);
  // the helper's file has travelled too
  await W.until(() => names.every((n) => marked(W.dirs[n]).some((f) => f.includes(AGENT))), 'every device holds the helper file', 90_000, 500);
  const r = (await row('A'))!;
  return r.versions.find((v) => v.version !== r.mainVersion)!.version;
}
const gone = (names: string[]) => async (): Promise<boolean> => names.every((n) => marked(W.dirs[n]).length === 0);
const settled = async (names: string[], what = 'the words are gone everywhere'): Promise<void> => {
  try { await W.until(gone(names), what, 120_000, 500); }
  catch (e) { throw new Error(`${String(e).slice(0, 300)}\n${names.map((n) => `${n}: ${marked(W.dirs[n]).join(' ')}`).join('\n')}`); }
};

/** A kept copy of a file a message of `chat` attached under `recorded`. */
function keptAttachment(n: string, chat: string, recorded: string, name: string): string {
  const f = path.join(W.dirs[n], 'mesh', 'side', 'files', sideChatDir(chat), 'att', createHash('sha256').update(recorded).digest('hex').slice(0, 16), '1-00000000-000000000000', name);
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${name} bytes`);
  return f;
}
const versionText = async (n: string, version: string): Promise<string> => Buffer.concat(await W.devs[n].svc.chatLines(version, 0, await lineCount(n, version))).toString('utf8');
const lineCount = async (n: string, version: string): Promise<number> => (await row(n))?.versions.find((v) => v.version === version)?.lines ?? 0;

/** The app's sessions on one device, as the delete sees them: one open session of the chat. */
function session() {
  const app = { open: true, reply: false, waiting: false, ended: [] as string[],
    hasSession: () => app.open, replyRunning: () => app.reply, messageWaiting: () => app.waiting,
    endSession: async (chat: string) => { app.open = false; app.ended.push(chat); return { windowId: null }; } };
  return app;
}

describe('delete this version', () => {
  // another chat's files may be packed and on their way to another device at the moment of a delete
  it('drops only this chat\'s prepared transfers', async () => {
    await world(['A', 'B']);
    const version = await twoVersions(['A', 'B']);
    const made = (chat: string): string => { const f = path.join(W.dirs.A, 'mesh', 'side', 'out', sideChatDir(chat), 'fetch-abc.bundle'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'prepared'); return f; };
    const mine = made(CHAT); const other = made('claude-code:another-chat');
    await W.devs.A.svc.deleteVersion(CHAT, version);
    await W.until(() => !fs.existsSync(mine), 'this chat\'s prepared copy goes', 60_000);
    expect(fs.existsSync(other)).toBe(true);
  }, 180_000);

  it('removes its words from every device, one of them away at the time, and leaves the chat as it was', async () => {
    const roots = await world(['A', 'B', 'C']);
    const version = await twoVersions(['A', 'B', 'C']);
    const before = fs.readFileSync(fileIn(W.devs.A.home));
    const main = async () => Buffer.concat(await W.devs.A.svc.chatLines((await row('A'))!.mainVersion!, 0, 8));
    const mainBefore = await main();
    expect(marked(W.dirs.C).length, 'C has the words before').toBeGreaterThan(0);
    await W.stop('C');
    expect(await W.devs.A.svc.deleteVersion(CHAT, (await row('A'))!.mainVersion!), 'the chat itself cannot be deleted here').toEqual({ ok: false, why: 'chat-not-found' });
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    await W.boot('C', roots('C'));
    await settled(['A', 'B', 'C']);
    await W.elapse(120_000);
    await settled(['A', 'B', 'C']);
    for (const n of ['A', 'B', 'C']) expect((await row(n))!.versions.map((v) => v.version), n).toEqual([(await row('A'))!.mainVersion]);
    expect(fs.readFileSync(fileIn(W.devs.A.home)).equals(before)).toBe(true);
    expect((await main()).equals(mainBefore)).toBe(true);
    // the old file turning up again (a backup put back) is removed again, not shown
    fs.writeFileSync(fileIn(W.devs.B.home, '-restored'), Buffer.concat(OTHER));
    await W.devs.B.svc.chatFeedPoke();
    await settled(['A', 'B', 'C'], 'a restored copy goes again');
  }, 600_000);

  it('removes attached copies only the deleted lines name, and leaves a resumed chat whole', async () => {
    await world(['A', 'B'], { A: { projectIsHere: async () => true } });
    const version = await twoVersions(['A', 'B']);
    const only = `/tmp/nowhere/${MARK}.png`;
    for (const n of ['A', 'B']) keptAttachment(n, CHAT, only, `${MARK}.png`);
    const resumed = await W.devs.A.svc.resumeVersion(CHAT, version);
    if (!resumed.ok) throw new Error(resumed.why);
    const newId = resumed.chat.split(':')[1];
    const newFiles = (): string[] => marked(W.dirs.A).filter((f) => f.includes(newId) || f.includes(sideChatDir(resumed.chat))).sort();
    await W.until(async () => (await W.devs.A.svc.chats()).some((c) => c.chatId === resumed.chat), 'the resumed chat is listed', 60_000);
    await W.elapse(30_000);
    const before = newFiles().map((f) => [f, fs.readFileSync(path.join(W.dirs.A, f), 'utf8')]);
    expect(before.length, 'the resumed chat has its own copy of the words, helper and attachment').toBeGreaterThanOrEqual(3);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await W.elapse(120_000);
    for (const [f, text] of before) expect(fs.readFileSync(path.join(W.dirs.A, f), 'utf8'), f).toBe(text);
    const resumedRow = (await W.devs.A.svc.chats()).find((c) => c.chatId === resumed.chat)!;
    expect(Buffer.concat(await W.devs.A.svc.chatLines(resumedRow.mainVersion!, 0, resumedRow.versions[0].lines)).toString()).toContain(`${MARK} reply`);
    // what still holds the words belongs to the resumed chat and nothing else
    for (const n of ['A', 'B']) expect(marked(W.dirs[n]).filter((f) => f.includes(sideChatDir(CHAT)) || f.includes(ID) || f.includes(`versions/${version}`)), n).toEqual([]);
  }, 600_000);

  for (const order of [['B', 'C'], ['C', 'B']]) {
    it(`keeps a version written on by a device that was away (${order.join(' then ')} returns)`, async () => {
      const roots = await world(['A', 'B', 'C']);
      const version = await twoVersions(['A', 'B', 'C']);
      await W.stop('B'); await W.stop('C');
      expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
      await settled(['A']);
      // B never heard of it, and someone carried on there
      fs.appendFileSync(fileIn(W.devs.B.home), Buffer.concat(turn('y', 'carried on anyway')));
      for (const n of order) { await W.boot(n, roots(n)); await W.elapse(60_000); }
      await W.until(async () => (await Promise.all(['A', 'B', 'C'].map((n) => lineCount(n, version)))).every((l) => l === 6), `all six lines back everywhere: ${await Promise.all(['A', 'B', 'C'].map((n) => lineCount(n, version)))}`, 180_000, 500);
      for (const n of ['A', 'B', 'C']) expect(await versionText(n, version), n).toContain('carried on anyway');
      // and it can be deleted again, now that the new words have been seen
      expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
      await settled(['A', 'B', 'C'], 'deleted again');
    }, 600_000);
  }

  for (const where of ['A', 'B']) for (const at of ['before-note', 'noted', 'file-removed', 'side-removed', 'sides-done', 'copy-erased', 'done']) {
    if (where === 'A' && at === 'file-removed') continue;   // A has no file of the deleted version
    it(`finishes after ${where} is killed at "${at}"`, async () => {
      let armed = false; let hit = false;
      const roots = await world(['A', 'B'], { [where]: { eraseStep: (n: string) => { if (armed && n === at) { hit = true; armed = false; throw new Error('killed'); } } } });
      const version = await twoVersions(['A', 'B']);
      const before = fs.readFileSync(fileIn(W.devs.A.home));
      armed = true;
      await W.devs.A.svc.deleteVersion(CHAT, version).catch(() => undefined);
      await W.until(() => hit, `the kill at ${at}`, 60_000, 100);
      await W.stop(where);
      await W.boot(where, { ...roots(where), eraseStep: undefined });
      await settled(['A', 'B']);
      expect(fs.readFileSync(fileIn(W.devs.A.home)).equals(before)).toBe(true);
      for (const n of ['A', 'B']) expect((await row(n))!.versions.map((v) => v.lines), n).toEqual([8]);
    }, 600_000);
  }

  it('closes an idle session on the deleted version first, then removes it', async () => {
    const app = session();
    await world(['A', 'B'], { B: { sessions: app } });
    const version = await twoVersions(['A', 'B']);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    expect(app.ended).toEqual([CHAT]);
    for (const n of ['A', 'B']) expect((await row(n))!.versions.map((v) => v.lines), n).toEqual([8]);
  }, 600_000);

  for (const busy of ['replyRunning', 'messageWaiting'] as const) {
    it(`keeps the version, under the same id, when its open session is busy (${busy})`, async () => {
      const app = session(); app[busy === 'replyRunning' ? 'reply' : 'waiting'] = true;
      await world(['A', 'B'], { B: { sessions: app } });
      const version = await twoVersions(['A', 'B']);
      expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
      await W.elapse(120_000);
      // the reply lands afterwards: it goes into the version it was written for
      fs.appendFileSync(fileIn(W.devs.B.home), Buffer.concat(turn('y', 'carried on anyway')));
      await W.devs.B.svc.chatFeedPoke();
      await W.until(async () => (await Promise.all(['A', 'B'].map((n) => lineCount(n, version)))).every((l) => l === 6), 'all six lines under the same id', 180_000, 500);
      for (const n of ['A', 'B']) { expect(await versionText(n, version), n).toContain('carried on anyway'); expect((await row(n))!.versions.length, n).toBe(2); }
      expect(app.ended).toEqual([]);
      expect(fs.existsSync(fileIn(W.devs.B.home))).toBe(true);
      // idle again: an ordinary delete works (the earlier "kept" does not outlast it)
      app.reply = app.waiting = false;
      expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
      await settled(['A', 'B'], 'deleted again');
    }, 600_000);
  }

  it('waits while the file was just written by something outside the app, erasing nothing there', async () => {
    await world(['A', 'B'], { B: { fileQuietMs: 5 * 60_000 } });
    const version = await twoVersions(['A', 'B']);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await W.elapse(120_000);
    expect(marked(W.dirs.A)).toEqual([]);
    expect(fs.existsSync(fileIn(W.devs.B.home))).toBe(true);
    const old = new Date(Date.now() - 3_600_000);
    for (const f of [fileIn(W.devs.B.home), helperIn(W.devs.B.home)]) fs.utimesSync(f, old, old);
    await settled(['A', 'B'], 'quiet: removed');
  }, 600_000);

  it('does not wait for a file the app’s own session wrote, once the app has ended that session', async () => {
    await world(['A', 'B'], { B: { fileQuietMs: 5 * 60_000 } });
    const version = await twoVersions(['A', 'B']);
    W.devs.B.svc.sessionClosed(CHAT);   // what a hand-over does when it ends the session
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
  }, 600_000);

  it('never removes the main chat’s own files, whatever words the deleted version used', async () => {
    await world(['A', 'B']);
    const A = W.devs.A; const B = W.devs.B;
    const side = path.join(path.dirname(fileIn(A.home)), ID);
    const files = ['session-memory/summary.md', 'subagents/workflows/wf_1/journal.jsonl', 'tool-results/output.txt'].map((r) => path.join(side, r));
    for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'belongs to the main chat\n'); }
    fs.writeFileSync(fileIn(A.home), Buffer.concat(MAIN)); await A.svc.chatFeedPoke();
    await W.until(async () => !!(await row('B')), 'B knows', 60_000);
    fs.writeFileSync(fileIn(B.home), Buffer.concat([...SHARED, ...turn('x', `${MARK} give me a summary of the journal and its output`)]));
    await B.svc.chatFeedPoke();
    await W.until(async () => (await row('A'))?.versions.length === 2, 'two', 90_000);
    await W.elapse(60_000);
    const r = (await row('A'))!; const version = r.versions.find((v) => v.version !== r.mainVersion)!.version;
    expect(await A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    fs.writeFileSync(files[0], 'the main chat writes its memory again\n');
    fs.appendFileSync(fileIn(A.home), Buffer.concat(turn('9', 'main goes on'))); await A.svc.chatFeedPoke(); await W.elapse(120_000);
    for (const f of files) expect(fs.existsSync(f), f).toBe(true);
  }, 600_000);

  it('a delete that names the chat itself loses, also on a device that does not have it yet', async () => {
    const roots = await world(['A', 'B', 'C']);
    await W.stop('C');
    fs.writeFileSync(fileIn(W.devs.A.home), Buffer.concat(MAIN)); await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => !!(await row('B')), 'B knows', 60_000);
    const main = (await row('A'))!.mainVersion!;
    await W.devs.B.svc.flagChat(CHAT, `erase:${main}:999`, true);
    await W.stop('A'); await W.stop('B');
    for (const n of ['A', 'B', 'C']) await W.boot(n, roots(n));
    await W.until(async () => (await Promise.all(['A', 'B', 'C'].map((n) => lineCount(n, main)))).every((l) => l === 8), 'everyone has the chat', 240_000, 500);
    await W.elapse(120_000);
    for (const n of ['A', 'B', 'C']) { expect((await row(n))!.mainVersion, n).toBe(main); expect(await versionText(n, main), n).toContain('main four'); }
  }, 600_000);

  it('a device paired after the delete never gets the words', async () => {
    W = serviceWorld(['A', 'B', 'D']);
    const roots = (n: string) => ({ chatRoots: [{ runtime: 'claude-code' as const, dir: path.join(W.dirs[n], 'home', '.claude', 'projects') }], chatInUse: () => false, fileQuietMs: 0 });
    for (const n of ['A', 'B']) await W.boot(n, roots(n));
    await W.devs.A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => ['A', 'B'].every((n) => W.devs[n].svc.status().rosterCount >= 3), 'both', 60_000);
    const version = await twoVersions(['A', 'B']);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    await W.boot('D', roots('D')); await W.pair('A', 'D');
    await W.until(async () => { const r = await row('D'); return !!r?.mainVersion && r.lines === 8; }, 'D has the chat', 240_000, 500);
    await W.elapse(120_000);
    await settled(['A', 'B', 'D']);
    expect((await row('D'))!.versions.length).toBe(1);
  }, 600_000);

  it('"Continue here" after it, on the device that wrote the deleted version, continues the chat and never the deleted line', async () => {
    const roots = await world(['A', 'B'], { B: { projectIsHere: async () => true } });
    const version = await twoVersions(['A', 'B']);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    await W.stop('A');
    await W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(async () => fs.readdirSync(W.devs.B.claudeDir, { recursive: true }).map(String).some((f) => f.endsWith('.jsonl') && fs.readFileSync(path.join(W.devs.B.claudeDir, f), 'utf8').includes('main four')), 'B has a file to continue', 120_000, 500);
    await W.elapse(60_000);
    expect(marked(W.dirs.B)).toEqual([]);
    await W.boot('A', roots('A'));
    await W.elapse(120_000);
    await settled(['A', 'B']);
  }, 600_000);

  it('pressed where the version was written, its computer off: that computer keeps the whole chat, without a file, and continues it', async () => {
    const said = (text: string): string[] => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; message?: unknown }).filter((o) => o.message).map((o) => JSON.stringify(o.message));
    const roots = await world(['A', 'B'], { B: { projectIsHere: async () => true } });
    const version = await twoVersions(['A', 'B']);
    const chat = async (n: string) => versionText(n, (await row(n))!.mainVersion!);
    // (a reply counts as finished once Claude Code has written its closing line; a takeover carries the chat on from the last finished reply)
    fs.appendFileSync(fileIn(W.devs.A.home), nl({ type: 'system', subtype: 'turn_duration', uuid: 's-4', sessionId: ID, durationMs: 1 }));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => (await Promise.all(['A', 'B'].map(async (n) => lineCount(n, (await row(n))!.mainVersion!)))).every((l) => l === 9), 'both hold the closing line', 60_000);
    const whole = fs.readFileSync(fileIn(W.devs.A.home)).toString('utf8');
    expect(await chat('A')).toBe(whole); expect(await chat('B')).toBe(whole);
    await W.stop('A');
    expect(await W.devs.B.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['B']);
    expect(fs.existsSync(fileIn(W.devs.B.home)), 'the only file of the chat there was the deleted version').toBe(false);
    const here = async () => chatFacts([(await row('B'))!], { self: W.devs.B.svc.status().deviceId, online: new Set(), names: new Map() })[0];
    for (const when of ['after the delete', 'after a restart']) {
      expect(await here(), when).toMatchObject({ contents: 'here', isThisDevice: false });
      expect((await here()).bytesHere, when).toBe((await here()).bytesTotal);
      expect(await chat('B'), when).toBe(whole);
      if (when === 'after the delete') { await W.stop('B'); await W.boot('B', roots('B')); await W.elapse(60_000); }
    }
    await W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' });
    const written = (): string | undefined => fs.readdirSync(W.devs.B.claudeDir, { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl') && !f.includes('subagents')).map((f) => fs.readFileSync(path.join(W.devs.B.claudeDir, f), 'utf8')).find((t) => t.includes('main four'));
    await W.until(() => !!written(), 'B has a file to continue', 120_000, 500);
    expect(said(written()!), 'every message of the chat').toEqual(said(whole));
    await W.boot('A', roots('A'));
    await W.elapse(120_000);
    await settled(['A', 'B']);
    expect(said(await chat('A'))).toEqual(said(whole)); expect(said(await chat('B'))).toEqual(said(whole));
    expect(fs.readFileSync(fileIn(W.devs.A.home)).toString('utf8'), 'the other computer’s own file').toBe(whole);
  }, 600_000);

  it('removes helper files from a device that had them but never the version’s lines', async () => {
    const roots = await world(['A', 'B', 'C']);
    fs.writeFileSync(fileIn(W.devs.A.home), Buffer.concat(MAIN)); await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => (await lineCount('C', (await row('C'))?.mainVersion ?? '')) === 8, 'C has the chat', 90_000);
    await W.stop('C');
    fs.writeFileSync(fileIn(W.devs.B.home), Buffer.concat(OTHER));
    fs.writeFileSync(helperIn(W.devs.B.home), nl({ type: 'user', uuid: 'h1', message: { role: 'user', content: `${MARK} helper work` } }));
    await W.devs.B.svc.chatFeedPoke();
    await W.until(async () => (await row('A'))?.versions.length === 2 && marked(W.dirs.A).some((f) => f.includes(AGENT)), 'A has the version and its helper', 120_000, 500);
    fs.writeFileSync(helperIn(W.devs.C.home), fs.readFileSync(helperIn(W.devs.B.home)));
    const r = (await row('A'))!;
    expect(await W.devs.A.svc.deleteVersion(CHAT, r.versions.find((v) => v.version !== r.mainVersion)!.version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    await W.boot('C', roots('C'));
    await settled(['A', 'B', 'C']);
  }, 600_000);

  it('a running reply brings back only the version it is writing on, not one deleted earlier', async () => {
    const app = session(); app.open = false;
    const roots = await world(['A', 'B', 'C'], { B: { sessions: app } });
    const mine = await twoVersions(['A', 'B', 'C']);
    fs.writeFileSync(fileIn(W.devs.C.home), Buffer.concat([...SHARED, ...turn('c1', `${MARK} third line from C`)]));
    await W.devs.C.svc.chatFeedPoke();
    await W.until(async () => (await Promise.all(['A', 'B', 'C'].map(row))).every((r) => r?.versions.length === 3), 'three', 120_000, 500);
    await W.elapse(60_000);
    const r = (await row('A'))!; const theirs = r.versions.find((v) => v.version !== mine && v.version !== r.mainVersion)!.version;
    await W.stop('C');   // away while both deletes are pressed
    expect(await W.devs.A.svc.deleteVersion(CHAT, theirs)).toEqual({ ok: true });
    await W.elapse(120_000);
    app.open = true; app.reply = true;   // a reply is running on B's own version
    expect(await W.devs.A.svc.deleteVersion(CHAT, mine)).toEqual({ ok: true });
    await W.elapse(120_000);
    await W.boot('C', roots('C')); await W.elapse(240_000);
    for (const n of ['A', 'B', 'C']) {
      expect((await row(n))!.versions.map((v) => v.version).sort(), n).toEqual([mine, (await row('A'))!.mainVersion].sort());
      for (const f of fs.readdirSync(W.dirs[n], { withFileTypes: true, recursive: true })) if (f.isFile()) expect(fs.readFileSync(path.join(f.parentPath, f.name)).includes('third line from C'), `${n} ${f.name}`).toBe(false);
    }
  }, 600_000);

  it('"Continue here" on the deleted version’s writer keeps it deleted while a device still holding it is away', async () => {
    const roots = await world(['A', 'B', 'C'], { B: { projectIsHere: async () => true } });
    const version = await twoVersions(['A', 'B', 'C']);
    await W.stop('C');
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    await W.stop('A');
    await W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.elapse(60_000);
    await W.boot('C', roots('C')); await W.elapse(240_000);
    await settled(['B', 'C']);
    await W.boot('A', roots('A')); await W.elapse(240_000);
    await settled(['A', 'B', 'C']);
    for (const n of ['A', 'B', 'C']) expect((await row(n))!.versions.map((v) => v.version), n).not.toContain(version);
  }, 600_000);

  // The order that cancelled a delete now and then, made certain: the away device hears the delete and "continued there" before it has the chat's newer data
  // (the network holds back everything but the control log). Its guess "longest copy by the new device" is then the deleted version itself.
  it.each(['', ' and it has only the first part of the chat', ' and is restarted while it cannot tell', ' and a second version that was not deleted stays'])(
    'a device that hears of "Continue here" too early still deletes%s', async (how) => {
      const roots = await world(['A', 'B', 'C'], { B: { projectIsHere: async () => true } });
      const version = await twoVersions(['A', 'B', 'C']);
      const three = how.includes('second version'); const behind = how.includes('first part');
      if (three) {
        fs.writeFileSync(fileIn(W.devs.C.home), Buffer.concat([...SHARED, ...turn('c1', 'third line from C')]));
        await W.devs.C.svc.chatFeedPoke();
        await W.until(async () => (await Promise.all(['A', 'B', 'C'].map(row))).every((r) => r?.versions.length === 3), 'three', 120_000, 500);
        await W.elapse(60_000);
      }
      await W.stop('C');
      if (behind) {
        fs.appendFileSync(fileIn(W.devs.A.home), Buffer.concat([...turn('5', 'main five'), ...turn('6', 'main six')]));
        await W.devs.A.svc.chatFeedPoke();
        await W.until(async () => (await row('B'))?.versions.find((v) => v.version !== version)?.lines === 12, 'B has the longer chat', 120_000, 500);
      }
      expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
      await settled(['A', 'B']);
      await W.stop('A');
      await W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' });
      await W.elapse(60_000);
      for (const g of W.hub.groups.keys()) if (!g.startsWith('ctl.')) W.hub.groups.set(g, []);
      W.devs.B.carrier.passFilter = (g) => (g.startsWith('ctl.') ? 'deliver' : 'drop');
      await W.boot('C', roots('C')); await W.elapse(240_000);
      if (how.includes('restarted')) { await W.stop('C'); await W.boot('C', roots('C')); await W.elapse(120_000); }
      // whatever it could or could not decide, it has not switched the delete off
      expect((await row('B'))!.versions.map((v) => v.version), 'B').not.toContain(version);
      // (without the chat's line it neither switches the delete off nor acts on it)
      if (behind) expect(marked(W.dirs.C).length, 'C waits').toBeGreaterThan(0);
      W.devs.B.carrier.passFilter = null;
      await W.boot('A', roots('A')); await W.elapse(240_000);
      await settled(['A', 'B', 'C']);
      for (const n of ['A', 'B', 'C']) {
        const r = (await row(n))!;
        expect(r.versions.map((v) => v.version), n).not.toContain(version);
        const all = (await Promise.all(r.versions.map((v) => versionText(n, v.version)))).join('');
        expect(all, `${n}: the chat is whole`).toContain(behind ? 're main six' : 're main four');
        if (three) expect(all, n).toContain('third line from C');
      }
    }, 600_000);

  it('a file left on disk and typed into later brings the version back under its own id', async () => {
    await world(['A', 'B']);
    const version = await twoVersions(['A', 'B']);
    fs.appendFileSync(fileIn(W.devs.B.home), 'not a line the runtime writes\n');
    await W.devs.B.svc.chatFeedPoke();
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await W.elapse(120_000);
    fs.appendFileSync(fileIn(W.devs.B.home), Buffer.concat(turn('y', 'carried on anyway')));
    await W.devs.B.svc.chatFeedPoke(); await W.elapse(180_000);
    for (const n of ['A', 'B']) {
      const r = (await row(n))!;
      expect(r.versions.map((v) => v.version).sort(), n).toEqual([r.mainVersion, version].sort());
      expect(await versionText(n, version), n).toContain('carried on anyway');
    }
  }, 600_000);

  it('keeps a saved tool result that a chat forked from the deleted version in a terminal still points to', async () => {
    await world(['A', 'B']);
    const version = await twoVersions(['A', 'B']);
    const result = (name: string): string => { const f = path.join(path.dirname(fileIn(W.devs.B.home)), ID, 'tool-results', `${name}.txt`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${name}\n`); return f; };
    const shared = result('toolu_forkedresult01'); const alone = result('toolu_onlydeleted002');
    const call = (id: string): Buffer => nl({ type: 'assistant', uuid: `c-${id}`, sessionId: ID, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } });
    fs.appendFileSync(fileIn(W.devs.B.home), Buffer.concat([call('toolu_forkedresult01'), call('toolu_onlydeleted002')]));
    const fork = path.join(path.dirname(fileIn(W.devs.B.home)), '9e9e9e9e-1111-4222-8333-444455556666.jsonl');
    // the fork's own lines carry its own id, and the path of the file it was forked from
    fs.writeFileSync(fork, nl({ type: 'user', uuid: 'f1', sessionId: '9e9e9e9e-1111-4222-8333-444455556666', toolUseResult: { persistedOutputPath: shared }, message: { role: 'user', content: 'forked' } }));
    await W.devs.B.svc.chatFeedPoke(); await W.elapse(120_000);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    expect(fs.existsSync(alone), 'the one only the deleted version used').toBe(false);
    expect(fs.existsSync(shared), 'the one the other chat points to').toBe(true);
  }, 600_000);

  it('takes only the deleted words out of chat search, and leaves it alone as the chat goes on', async () => {
    const dir = (n: string): string => path.join(W.dirs[n], 'search');
    const roots = await world(['A', 'B']);
    await W.stop('A'); await W.boot('A', { ...roots('A'), searchDir: dir('A') });
    // (a message the person typed: the shared fixture's carries a tool result, which search never indexes)
    fs.writeFileSync(fileIn(W.devs.A.home), Buffer.concat(MAIN)); await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => !!(await row('B')), 'B knows the chat', 60_000);
    fs.writeFileSync(fileIn(W.devs.B.home), Buffer.concat([...SHARED, user('u-t', `${MARK} typed`, { promptId: 'p1' }), answer('a-t', 're')])); await W.devs.B.svc.chatFeedPoke();
    await W.until(async () => (await row('A'))?.versions.length === 2 && (await row('A'))!.versions.every((v) => v.lines >= 4), 'two', 90_000);
    await W.elapse(60_000);
    const r = (await row('A'))!; const version = r.versions.find((v) => v.version !== r.mainVersion)!.version;
    fs.mkdirSync(dir('A'), { recursive: true });
    const index = path.join(dir('A'), 'claude-turns.jsonl');
    const entry = (c: string, x: string): string => `${JSON.stringify({ c, t: 1, ts: 'x', x })}\n`;
    // (the second line stands for words from a file Claude Code has since cleaned up: nothing on disk to read them from)
    const stays = entry(ID, 'shared question') + entry(ID, 'words from a cleaned-up file') + entry('other-chat', 'another chat');
    fs.writeFileSync(index, stays + entry(ID, `${MARK} typed`));
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await W.until(() => !fs.readFileSync(index, 'utf8').includes(MARK), 'the deleted message leaves the index', 120_000, 500);
    expect(fs.readFileSync(index, 'utf8')).toBe(stays);
    for (let i = 0; i < 4; i++) {
      fs.appendFileSync(fileIn(W.devs.A.home), Buffer.concat(turn(`m${i}`, `main goes on ${i}`))); await W.devs.A.svc.chatFeedPoke(); await W.elapse(60_000);
      expect(fs.readFileSync(index, 'utf8'), `after reply ${i + 1}`).toBe(stays);
    }
  }, 600_000);

  it('never removes a file holding a line it cannot read', async () => {
    await world(['A', 'B']);
    const version = await twoVersions(['A', 'B']);
    fs.appendFileSync(fileIn(W.devs.B.home), 'not a line the runtime writes\n');
    const before = fs.readFileSync(fileIn(W.devs.B.home));
    await W.devs.B.svc.chatFeedPoke();
    // WHY waited: a delete pressed before A has heard of that line keeps the version (it was written on elsewhere), which is another case
    await W.until(async () => (await row('A'))!.versions.some((v) => v.version === version && v.lines === 5), 'A has heard of the line', 90_000);
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await W.elapse(180_000);
    expect(fs.readFileSync(fileIn(W.devs.B.home)).equals(before)).toBe(true);
    for (const n of ['A', 'B']) expect((await row(n))!.versions.map((v) => v.lines), n).toEqual([8]);
  }, 600_000);

  it('never says "kept" for a device that was only away', async () => {
    const roots = await world(['A', 'B', 'C']);
    const version = await twoVersions(['A', 'B', 'C']);
    await W.stop('B'); await W.stop('C');
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    for (const n of ['C', 'B']) { await W.boot(n, roots(n)); await W.elapse(60_000); }
    await settled(['A', 'B', 'C']);
    for (const n of ['A', 'B', 'C']) expect(Object.keys((await row(n))!.flags).filter((f) => f.startsWith('kept:')), n).toEqual([]);
  }, 600_000);
  // the usual second version: "Continue here" forks the chat from the old host's copy, and what that host had not finished is left over
  for (const lateC of [false, true]) {
    it(`deletes what "Continue here" left behind, keeping the lines the chat was forked from${lateC ? ', also for a device that never had them' : ''}`, async () => {
      W = serviceWorld(['A', 'B', 'C']);
      const off = { chatInUse: () => false, fileQuietMs: 0 };
      const A = await W.boot('A', off); const B = await W.boot('B', off); await W.boot('C', off);
      await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
      await W.until(() => ['A', 'B', 'C'].every((n) => W.devs[n].svc.status().rosterCount >= 4), 'all know all', 90_000);
      const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: ID }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()];
      const file = (n: string): string => { const d = path.join(W.devs[n].claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${ID}.jsonl`); };
      if (lateC) await W.stop('C');
      fs.writeFileSync(file('A'), Buffer.concat([...done(1), ...done(2), cc.user('half', { sessionId: ID }), nl({ type: 'assistant', uuid: 'u3', sessionId: ID, message: { id: 'm-u3', model: 'synthetic-model-1', stop_reason: 'tool_use', content: [{ type: 'text', text: `${MARK} half a reply` }] } })]));
      await A.svc.chatFeedPoke();
      await W.until(async () => (await row('B'))?.lines === 8, 'B holds the chat', 30_000);
      A.carrier.setOnline(false);
      await B.svc.takeOver(CHAT, { reason: 'host-offline' });
      A.carrier.setOnline(true);
      const names = lateC ? ['A', 'B'] : ['A', 'B', 'C'];
      const other = async (n: string) => { const r = await row(n); return r?.versions.find((v) => v.version !== r.mainVersion && v.lines === 8 && v.behindBy === 0); };
      await W.until(async () => (await Promise.all(names.map(other))).every(Boolean), 'the left-over version is listed', 90_000, 500);
      const version = (await other('B'))!.version;
      const mainText = async (n: string): Promise<string> => { const r = await row(n); const v = r?.versions.find((x) => x.version === r.mainVersion); if (!v) return ''; return Buffer.concat(await W.devs[n].svc.chatLines(v.version, 0, v.lines)).toString(); };
      const before = await mainText('B');
      expect(before).not.toContain(MARK);
      expect(await B.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
      await W.elapse(60_000);
      if (lateC) await W.boot('C', off);
      await settled(['A', 'B', 'C']);
      await W.until(async () => (await Promise.all(['A', 'B', 'C'].map(async (n) => (await mainText(n)) === before))).every(Boolean), 'the chat is the same everywhere', 180_000, 500);
      for (const n of ['A', 'B', 'C']) expect((await row(n))!.versions.map((v) => v.version), n).toEqual([(await row('B'))!.mainVersion]);
    }, 600_000);
  }

  // both take over while cut off, each sees its own line as the chat, and a delete is pressed as soon as the other one shows up
  it('two devices that briefly disagree about which is the chat never delete the one that wins', async () => {
    await world(['A', 'B', 'C'], { B: { projectIsHere: async () => true }, C: { projectIsHere: async () => true } });
    fs.writeFileSync(fileIn(W.devs.A.home), Buffer.concat(MAIN)); await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => (await Promise.all(['B', 'C'].map(async (n) => (await row(n))?.lines))).every((l) => l === 8), 'B and C hold it', 90_000);
    for (const n of ['A', 'B', 'C']) W.devs[n].carrier.setOnline(false);
    for (const n of ['B', 'C']) {
      await W.devs[n].svc.takeOver(CHAT, { reason: 'host-offline' });
      const dir = W.devs[n].claudeDir;
      const mine = (): string | undefined => fs.readdirSync(dir, { recursive: true }).map(String).find((f) => f.endsWith('.jsonl') && fs.readFileSync(path.join(dir, f), 'utf8').includes('main four'));
      await W.until(() => !!mine(), `${n} has a file`, 60_000, 500);
      fs.appendFileSync(path.join(dir, mine()!), Buffer.concat(turn(`only-${n}`, `words from ${n}`)));
      await W.devs[n].svc.chatFeedPoke();
    }
    for (const n of ['B', 'C', 'A']) W.devs[n].carrier.setOnline(true);
    let pressed = 0;
    await W.until(async () => {
      for (const n of ['B', 'C']) {
        const r = await row(n); const other = r?.versions.find((v) => v.version !== r.mainVersion && v.lines > 8);
        if (!pressed && other && (await W.devs[n].svc.deleteVersion(CHAT, other.version)).ok) pressed++;
      }
      return pressed > 0;
    }, 'a second version was offered and deleted', 120_000, 100);
    await W.elapse(240_000);
    const views = await Promise.all(['A', 'B', 'C'].map(async (n) => { const r = (await row(n))!; return { main: r.mainVersion, text: r.mainVersion ? await versionText(n, r.mainVersion) : '' }; }));
    expect(new Set(views.map((v) => v.main)).size, 'all agree which is the chat').toBe(1);
    for (const v of views) { expect(v.text).toContain('main four'); expect(v.text).toMatch(/words from [BC]/); }
  }, 600_000);
});
