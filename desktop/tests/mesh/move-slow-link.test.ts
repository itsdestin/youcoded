// A move over a link so slow that questions about it go unanswered: the chat is handed over only once the other device says the files are in.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMover } from '../../src/main/mesh/move-chat';
import { SideFiles } from '../../src/main/mesh/side-files/sync';
import { cc } from './support/store/fixtures';
import { FetchClient } from '../../src/main/mesh/files/fetch';
import { moveAsAsked, serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const CHAT = `claude-code:${ID}`;

async function world() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const dir = path.join(A.claudeDir, '-synthetic-project'); const side = path.join(dir, ID, 'subagents');
  fs.mkdirSync(side, { recursive: true });
  fs.writeFileSync(path.join(side, 'agent-a1.jsonl'), '{"a":1}\n');
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([cc.user('q', { sessionId: ID, timestamp: new Date().toISOString() }), cc.block('m', 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === CHAT && r.lines === 3), 'B holds the chat', 10_000);
  /** Is the helper's file anywhere in Claude's own folders on B? */
  const there = () => fs.readdirSync(B.claudeDir, { recursive: true }).some((f) => String(f).endsWith(path.join(ID, 'subagents', 'agent-a1.jsonl')));
  const to = B.svc.status().deviceId;
  // (what a move asks about the chat's project is not this test's business)
  vi.spyOn(B.svc, 'projectShared').mockReturnValue(true);
  vi.spyOn(B.svc, 'projectNeedsSync').mockResolvedValue(false);
  vi.spyOn(B.svc.projectOwner, 'localProjectFolder').mockImplementation(async <T extends string | null>() => B.dir as T);
  const move = () => W.during(A.svc.moveChatTo(to, CHAT, false, undefined, { press: 'p1', start: false }), 'the move answered');
  const runsOn = async () => (await A.svc.chats()).find((r) => r.chatId === CHAT)?.hostDevice;
  return { A, B, there, to, move, runsOn };
}

/** The other device's answers to "are the files in yet?" do not get through until `heard` is set. */
function deafToFiles() {
  const link = { heard: false };
  const serve = ChatMover.prototype.serve;
  vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(function (this: ChatMover, from, a) {
    return a.role === 'prepare' && !link.heard ? Promise.resolve() : serve.call(this, from, a);
  });
  return link;
}

describe('a move over a link that leaves questions unanswered', () => {
  it('silence about the files is not a yes: the chat stays until they are in', async () => {
    const { A, there, to, move, runsOn } = await world();
    const link = deafToFiles();
    expect(await move()).toMatchObject({ ok: false, reason: 'chat-arriving' });
    expect(await runsOn()).toBe(A.svc.status().deviceId);
    link.heard = true;
    let r = await move();
    for (let i = 0; i < 10 && !r.ok && r.reason === 'chat-arriving'; i++) { await W.elapse(2_000, 500); r = await move(); }
    expect(r).toEqual({ ok: true });
    await W.until(async () => (await runsOn()) === to, 'the chat is over there', 60_000);
    expect(there()).toBe(true);
  }, 180_000);

  it('a device that never answers ends the move, and the chat stays where it was', async () => {
    const { A, move, runsOn } = await world();
    deafToFiles();
    const began = W.clock.now();
    let r = await move();
    for (let i = 0; i < 20 && !r.ok && r.reason === 'chat-arriving'; i++) { await W.elapse(2_000, 500); r = await move(); }
    expect(r).toMatchObject({ ok: false, reason: 'no-answer' });
    expect(W.clock.now() - began).toBeLessThan(120_000);
    expect(await runsOn()).toBe(A.svc.status().deviceId);
  }, 180_000);

  it('a link that goes silent at the four-minute mark ends the move, and the chat stays where it was', async () => {
    const { A, B, move, runsOn } = await world();
    const gate = new Promise<void>(() => undefined);
    vi.spyOn(SideFiles.prototype, 'prefetchSideFiles').mockImplementation(() => gate as never);
    const began = W.clock.now();
    // nothing gets through from here on, while both ends still look connected
    W.clock.setTimeout(() => {
      for (const d of [A, B]) { d.carrier.passFilter = () => 'drop'; (d.carrier as unknown as { hub: { holdFilter: () => 'drop' } }).hub.holdFilter = () => 'drop'; }
    }, 240_000);
    let r = await move();
    for (let i = 0; i < 200 && !r.ok && r.reason === 'chat-arriving'; i++) { await W.elapse(2_000, 500); r = await move(); }
    expect(W.clock.now() - began, 'it was still asking at the mark').toBeGreaterThanOrEqual(240_000);
    expect(r).toMatchObject({ ok: false, reason: 'no-answer' });
    expect(await runsOn()).toBe(A.svc.status().deviceId);
  }, 300_000);

  it('files still out after four minutes: the chat starts soon after the hand-over, and they arrive later', async () => {
    const { there, to, move, runsOn } = await world();
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    // both of the move's fetches, and the background one that pays what is owed, are real ones held until the gate opens
    for (const name of ['prefetchSideFiles', 'fetchSideFiles', 'sweep'] as const) {
      const real = SideFiles.prototype[name] as (this: SideFiles, ...a: unknown[]) => Promise<never>;
      vi.spyOn(SideFiles.prototype, name).mockImplementation(function (this: SideFiles, ...a: unknown[]) { return gate.then(() => real.call(this, ...a)); });
    }
    let r = await move(); let asked = W.clock.now();
    for (let i = 0; i < 40 && !r.ok && r.reason === 'chat-arriving'; i++) { await W.elapse(2_000, 500); asked = W.clock.now(); r = await move(); }
    expect(r).toEqual({ ok: true });
    expect(W.clock.now() - asked, 'the last try, which handed the chat over').toBeLessThan(25_000);
    await W.until(async () => (await runsOn()) === to, 'the chat is over there', 60_000);
    expect(there()).toBe(false);
    release();
    await W.until(there, 'the files arrived after all', 120_000);
  }, 180_000);

  it('files that have not changed since they were fetched are not asked for again after the hand-over', async () => {
    const { A, B, there, to } = await world();
    const after = sinceHandOver(A.svc.status().deviceId, to);
    expect(await moveAsAsked(W, B, to, CHAT, 'p1', 'the move answered', { start: false })).toEqual({ ok: true });
    await W.until(there, 'the helper file is on B', 60_000);
    expect(after()).not.toContain('file list');
  }, 180_000);

  it('a file whose content changed is asked about again, though its size and time did not', async () => {
    const { A, B, to } = await world();
    // (a rewritten file: a .jsonl changed in place counts as a second version and is set aside)
    const file = path.join(A.claudeDir, '-synthetic-project', ID, 'subagents', 'agent-a1.meta.json');
    fs.writeFileSync(file, '{"a":1}\n');
    const after = sinceHandOver(A.svc.status().deviceId, to);
    const real = ChatMover.prototype.prepare;
    // changed once B has its copy, before A closes the chat
    vi.spyOn(ChatMover.prototype, 'prepare').mockImplementation(async function (this: ChatMover, ...a) {
      const said = await real.apply(this, a);
      if (said === null) { const was = fs.statSync(file); fs.writeFileSync(file, '{"a":2}\n'); fs.utimesSync(file, was.atime, was.mtime); }
      return said;
    });
    expect(await moveAsAsked(W, B, to, CHAT, 'p1', 'the move answered', { start: false })).toEqual({ ok: true });
    await W.until(() => after().includes('file list'), 'B asked A what it has now', 60_000);
  }, 180_000);

  it('asks the computer that has the chat while the files are still coming, not after them', async () => {
    const { A, B, to, runsOn } = await world();
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    const real = SideFiles.prototype.prefetchSideFiles;
    vi.spyOn(SideFiles.prototype, 'prefetchSideFiles').mockImplementation(function (this: SideFiles, ...a) { return gate.then(() => real.apply(this, a)); });
    const roles = heardBy(A.svc.status().deviceId);
    // pressed on B, the computer the chat is going to
    const pressed = B.svc.moveChatTo(to, CHAT, false, undefined, { press: 'p1', start: false });
    await W.until(() => roles.includes('give'), 'A was asked while B still waits for the files', 4_000);
    expect(await runsOn()).toBe(A.svc.status().deviceId);
    release();
    expect(await W.during(pressed, 'the move answered')).toEqual({ ok: true });
  }, 180_000);
});

/** B's helper file, wherever Claude keeps it there. */
const helperOn = (dir: string): string => String(fs.readdirSync(dir, { recursive: true }).find((f) => String(f).endsWith(path.join(ID, 'subagents', 'agent-a1.jsonl'))) ?? '');

/** What B hears from A and asks of A about the files, in order. */
function sinceHandOver(a: string, b: string) {
  const seen: string[] = heardBy(b);
  const proto = FetchClient.prototype as unknown as { prepare(to: string, kind: string, ...rest: unknown[]): Promise<unknown> };
  const real = proto.prepare;
  vi.spyOn(proto, 'prepare').mockImplementation(function (this: unknown, to, kind, ...rest) {
    if (to === a && kind === 'fetch.side') seen.push('file list');
    return real.call(this, to, kind, ...rest);
  });
  return () => { expect(seen).toContain('yours'); return seen.slice(seen.indexOf('yours') + 1); };
}

/** The requests the device `id` hears, by role. */
function heardBy(id: string): string[] {
  const roles: string[] = [];
  const serve = ChatMover.prototype.serve;
  vi.spyOn(ChatMover.prototype, 'serve').mockImplementation(function (this: ChatMover, from, a) {
    if (from !== id) roles.push(a.role);
    return serve.call(this, from, a);
  });
  return roles;
}
