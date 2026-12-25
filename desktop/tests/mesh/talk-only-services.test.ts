// "Talk here; files stay there", the engine half, through the REAL services (two devices, in-memory relay): a chat whose project is on A is taken by B (which lacks the project) and continued talk-only,
// B's new lines reach A, the chat moves back to A, and A holds every line in order in ONE chat. The app's own parts (sessions) are stand-ins that record how they were asked to start.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 180_000 });
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { FILES_BACK_NOTE } from '../../src/main/mesh/talk-only-words';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64';
const CHAT = `claude-code:${SESSION}`;
const PROJECT = '/synthetic/talk-project';   // WHY a path no device has: the world shares one disk, so "has the project" is told by each service's own seam (projectIsHere)

async function setup(o: { failTalk?: boolean; signedOut?: boolean; bHasProject?: { v: boolean } } = {}) {
  W = serviceWorld(['A', 'B']);
  // WHY the seam: A "has" the project, B does not (the test world's devices share one real disk)
  const A = await W.boot('A', { projectIsHere: async () => true }); const B = await W.boot('B', { projectIsHere: async () => o.bHasProject?.v ?? false });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const slug = ccProjectSlug(PROJECT);
  const aFile = path.join(A.claudeDir, slug, `${SESSION}.jsonl`); const bFile = path.join(B.claudeDir, slug, `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(aFile), { recursive: true });
  fs.writeFileSync(aFile, Buffer.concat([cc.user('first question', { sessionId: SESSION, cwd: PROJECT }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.lines === 3; }, 'B holds the whole chat', 20_000);
  (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];

  // The app stand-in (shared by both services; calls are told apart by order, which the test drives step by step)
  const state = { live: 'A' as 'A' | 'B' | null, next: 'B' as 'A' | 'B' };   // `next`: who the next start is for (the test says; the stand-in is shared)
  const starts: Array<{ talkOnly?: boolean; note?: string; cwd: string | null; sessionId: string }> = []; const ends: string[] = [];
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && state.live ? 'app-1' : null), chatIdForSession: (s: string) => (s === 'app-1' && state.live ? CHAT : null),
    instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
  } as never);
  const app: MoveHostApp = {
    hasSession: (c) => c === CHAT && state.live !== null, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async (c) => { if (c === CHAT && state.live) { ends.push(state.live); state.live = null; } return { windowId: 7 }; },
    canStart: async () => null,
    // WHY separate from canStart: the takeover door asks only the sign-in question (a route that skips the screen's own pre-check must still be refused)
    signInRefusal: async () => (o.signedOut ? 'signed-out' : null),
    startSession: async (a) => { starts.push({ talkOnly: a.talkOnly, note: a.note, cwd: a.cwd, sessionId: a.sessionId }); if (o.failTalk && a.talkOnly) return false; state.live = state.next; return true; },
  };
  bindMoveHost(app);
  return { A, B, aFile, bFile, state, starts, ends };
}

describe('talk-only through two real services', () => {
  it('a choice to go on without the project reaches the other device, so it does not ask either', async () => {
    const { A, B } = await setup();
    expect(await A.svc.projectAnswered(CHAT)).toBe(false);
    await A.svc.noteProjectAnswered(CHAT);
    await W.until(async () => B.svc.projectAnswered(CHAT), 'the other device knows the answer', 30_000);
    // and nothing about how the chat starts changed
    expect((await B.svc.chats()).find((r) => r.chatId === CHAT)?.logicalVersions.find((v) => v.main)?.talkOnly).toBe(false);
  });
  it('B (no project) takes the chat, talks only, its lines reach A, the chat moves back to A: one chat, every line in order, talk-only off', async () => {
    const { A, B, aFile, bFile, starts, ends, state } = await setup();
    const mainTalk = async (svc: typeof A.svc) => (await svc.chats()).find((r) => r.chatId === CHAT)?.logicalVersions.find((v) => v.main)?.talkOnly;

    // B takes the chat over ("Continue here"); A's own session ends
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => ends.length === 1, 'A ended its session', 30_000);
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B placed the transcript', 30_000);
    // the file went to the chat's OWN project folder name although that folder is not on B: this is what lets the app find it by id
    expect(fs.existsSync(bFile)).toBe(true);

    // WITHOUT being asked, B refuses to start the chat: no home folder, no empty chat (nothing was started)
    expect(await B.svc.startChatHere(CHAT)).toBe(false);
    expect(starts).toHaveLength(0);
    expect(await mainTalk(B.svc)).toBe(false);

    // asked: it starts talk-only, with a note naming the device the files are on, and the control log says so
    state.next = 'B';
    expect(await B.svc.startChatHere(CHAT, { talkOnly: true, filesOn: 'A' })).toBe(true);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ talkOnly: true, cwd: PROJECT, sessionId: SESSION });
    expect(starts[0].note).toContain('on A');
    await W.until(async () => (await mainTalk(B.svc)) === true, 'the control log says talk-only on', 30_000);

    // the session (a stand-in) adds lines to the chat's one file; the feed carries them
    fs.appendFileSync(bFile, Buffer.concat([cc.user('talk question', { sessionId: SESSION, cwd: PROJECT }), cc.block('c2', 'end_turn', 'text', { sessionId: SESSION }), nl({ type: 'system', subtype: 'turn_duration', durationMs: 7 })]));  // WHY a different duration: an identical line would read as a repeat of the first exchange's
    await B.svc.chatFeedPoke();
    await W.until(async () => (await A.svc.chats()).find((x) => x.chatId === CHAT)?.versions.find((v) => v.writer === B.svc.status().deviceId)?.lines === 5, 'A holds the lines B added', 60_000);

    // the chat moves back to A, which has the project
    await A.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => ends.length === 2, 'B ended its talk-only session', 40_000);
    expect(state.live).toBeNull();
    await W.until(() => A.svc.hostStatus(CHAT)?.outcome === 'placed' || A.svc.hostStatus(CHAT)?.outcome === 'already-placed', 'A placed the transcript again', 40_000);
    state.next = 'A';
    expect(await A.svc.startChatHere(CHAT)).toBe(true);
    expect(starts).toHaveLength(2);
    expect(starts[1].talkOnly).toBeUndefined();
    expect(starts[1].note).toBe(FILES_BACK_NOTE);
    await W.until(async () => (await mainTalk(A.svc)) === false, 'the control log says talk-only off', 30_000);

    // A holds every line B added, in order, in ONE chat. WHY the placement is BESIDE A's own older file: A's older copy ends in a line the chat's later history does not contain (the turn-length line after the
    // reply), which is exactly "a chat that came back to this device" (become-host.ts); the older file is never touched, the chat resumes on the fresh id, and the list shows ONE row (placedAs).
    const st = A.svc.hostStatus(CHAT) as { outcome: string; file: string; beside?: { sessionId: string } };
    expect(st.outcome).toBe('placed'); expect(st.beside).toBeDefined();
    expect(starts[1].sessionId).toBe(st.beside!.sessionId);
    const read = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { type: string; message?: { content?: unknown } });
    const lines = read(st.file);
    expect(lines.map((l) => l.type)).toEqual(['user', 'assistant', 'user', 'assistant']);   // WHY no trailing turn-length line: the takeover point is the last finished reply (become-host.ts); that bookkeeping line stays in B's version
    expect(lines[0].message?.content).toBe('first question'); expect(lines[2].message?.content).toBe('talk question');
    expect(read(aFile)).toHaveLength(3);   // A's older file is exactly as it was
    expect((await A.svc.chats()).filter((r) => r.chatId === CHAT)).toHaveLength(1);
    expect((await A.svc.chats()).find((r) => r.chatId === CHAT)?.logicalVersions.filter((v) => !v.deleted && v.main)).toHaveLength(1);
    expect(A.svc.placedSessionOf(CHAT)).toBe(st.beside!.sessionId);
  });

  it('a device with no Claude sign-in refuses EVERY takeover at the one door: the chat stays where it was and nothing is started', async () => {
    const { A, B, starts, state } = await setup({ signedOut: true });
    A.carrier.setOnline(false);                                     // the chat's device is off: taking over is the only way
    // the direct door (the chip menu, a move asked for by another device)
    await expect(B.svc.takeOver(CHAT, { reason: 'chip', knowing: true })).rejects.toThrow(/signed-out/);
    // "Continue without project files" and the strips: the screen's own pre-check passes (canStart says yes), the door still refuses, by name
    const r = await new MeshDevicesUi(B.svc).continueHere({ chatId: CHAT, talkOnly: true });
    expect(r).toMatchObject({ ok: false, failure: { reason: 'signed-out' } });
    expect(starts).toEqual([]);
    expect(state.live).toBe('A');
    expect((await A.svc.chats()).find((x) => x.chatId === CHAT)?.hostDevice).toBe(A.svc.status().deviceId);
  });

  it('a talk-only start that fails after the chat arrived keeps it there with nothing lost and says so; the other device can ask for it back', async () => {
    const { A, B, aFile, starts, state } = await setup({ failTalk: true });
    // WHY patched: the world has no relay presence list (the move needs to know B sees A on)
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    const before = fs.readFileSync(aFile, 'utf8');
    state.next = 'B';
    const r = await new MeshDevicesUi(B.svc).continueHere({ chatId: CHAT, talkOnly: true });
    expect(r).toMatchObject({ ok: false, failure: { here: true, stayed: CHAT } });
    expect(starts[0]).toMatchObject({ talkOnly: true });   // B did try
    expect((await B.svc.chats()).find((x) => x.chatId === CHAT)?.hostDevice).toBe(B.svc.status().deviceId);
    expect(state.live, 'nothing runs it, and nothing was started behind the person\u2019s back').toBeNull();
    expect(fs.readFileSync(aFile, 'utf8')).toBe(before);   // A's own file is exactly as it was
  });

  it('the talk-only note is added at every start while the log says talk-only, and the "files are back" note exactly once per return (talk -> back -> talk -> back)', async () => {
    // WHY one device whose project comes and goes (the seam is switchable): the choice at a start depends only on where the project stands and what the control log says
    const has = { v: false };
    const { A, B, starts, state } = await setup({ bHasProject: has });
    const kind = (s: { talkOnly?: boolean; note?: string }) => (s.talkOnly ? 'talk' : s.note === FILES_BACK_NOTE ? 'back' : s.note ? 'other' : 'plain');
    const mainTalk = async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.logicalVersions.find((v) => v.main)?.talkOnly;
    const restart = async (ask?: boolean) => { state.live = null; state.next = 'B'; expect(await B.svc.startChatHere(CHAT, ask ? { talkOnly: true, filesOn: 'A' } : undefined)).toBe(true); };
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B placed the chat', 30_000);
    void A;
    await restart(true);  expect(await mainTalk()).toBe(true);        // asked: talk-only, `on` written
    await restart();                                                  // restarted, not asked: the log says talk-only, so it stays talk-only, with the note
    await restart();                                                  // and again
    has.v = true; await restart(); expect(await mainTalk()).toBe(false);   // the project is here now: ONE "files are back", `off` written
    await restart();                                                  // restarted again: no second note
    has.v = false; await restart(true); expect(await mainTalk()).toBe(true);   // talk-only again
    await restart();
    has.v = true; await restart(); expect(await mainTalk()).toBe(false);   // back again: the note is sent again, once
    await restart();
    expect(starts.map(kind)).toEqual(['talk', 'talk', 'talk', 'back', 'plain', 'talk', 'talk', 'back', 'plain']);
    for (const s of starts.filter((x) => x.talkOnly)) expect(s.note).toContain('You cannot read, search, create');
  });
  it('a RESTRICTED start (declined folder question) starts the chat without its files although the project is here; it does not stick: the next normal open brings the files back, once', async () => {
    const has = { v: true };
    const { B, starts, state } = await setup({ bHasProject: has });
    const kind = (s: { talkOnly?: boolean; note?: string }) => (s.talkOnly ? 'talk' : s.note === FILES_BACK_NOTE ? 'back' : s.note ? 'other' : 'plain');
    const mainTalk = async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.logicalVersions.find((v) => v.main)?.talkOnly;
    const restart = async (o?: { talkOnly?: boolean; filesOn?: string | null; restricted?: boolean }) => { state.live = null; state.next = 'B'; expect(await B.svc.startChatHere(CHAT, o)).toBe(true); };
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B placed the chat', 30_000);
    await restart({ talkOnly: true, filesOn: 'A', restricted: true });
    expect(kind(starts[0])).toBe('talk'); expect(await mainTalk()).toBe(true);        // no files this time, and the log says so truthfully
    await restart();                                                                  // a normal open: the project is here, so the files come back (the mark did not stick)
    expect(kind(starts[1])).toBe('back'); expect(await mainTalk()).toBe(false);
    await restart();
    expect(kind(starts[2])).toBe('plain');                                            // and only once
  });
  it('a restricted start does not survive a restart of the app (it is memory for one start), and two starts of one chat at once share one answer', async () => {
    const has = { v: true };
    const { B, starts, state } = await setup({ bHasProject: has });
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B placed the chat', 30_000);
    state.live = null; state.next = 'B';
    const both = await Promise.all([B.svc.startChatHere(CHAT, { talkOnly: true, filesOn: 'A', restricted: true }), B.svc.startChatHere(CHAT)]);
    expect(both).toEqual([true, true]); expect(starts).toHaveLength(1);              // one start, not two racing over the marks
    // a restart of the service forgets the mark: the chat is decided from the folder and the log again
    await W.stop('B'); const B2 = await W.boot('B', { projectIsHere: async () => true });
    state.live = null; state.next = 'B';
    expect(await B2.svc.startChatHere(CHAT)).toBe(true);
    expect(starts[starts.length - 1].talkOnly).toBeFalsy();
  });
  it('the start the WINDOW makes itself (Resume list, Continue here) is decided from the same log: talk-only note while the project is missing, the "files are back" note exactly once per return', async () => {
    const has = { v: false };
    const { B, state } = await setup({ bHasProject: has });
    const mainTalk = async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.logicalVersions.find((v) => v.main)?.talkOnly;
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B placed the chat', 30_000);
    expect(await B.svc.windowStartPlan(CHAT, false)).toEqual({ refuse: true });         // a Mesh chat, not talk-only, project missing: refused (never the home folder with every tool)
    expect(await B.svc.windowStartPlan(CHAT, true)).toBeNull();                         // project here: an ordinary start
    expect(await B.svc.windowStartPlan('claude-code:not-a-mesh-chat', false)).toBeNull(); // a chat the Mesh does not know: unchanged
    state.live = null; state.next = 'B'; expect(await B.svc.startChatHere(CHAT, { talkOnly: true, filesOn: 'A' })).toBe(true);
    expect(await mainTalk()).toBe(true);
    const talk = await B.svc.windowStartPlan(CHAT, false);                             // restarted by the window while the project is still missing
    expect(talk).toMatchObject({ talkOnly: true }); expect((talk as { note: string }).note).toContain('empty placeholder');
    for (let round = 0; round < 2; round++) {
      has.v = true;
      const back = await B.svc.windowStartPlan(CHAT, true);
      expect(back).toMatchObject({ talkOnly: false, note: FILES_BACK_NOTE });
      await (back as { after: () => Promise<void> }).after();
      expect(await mainTalk()).toBe(false);
      expect(await B.svc.windowStartPlan(CHAT, true)).toBeNull();                      // once per return: the next start carries no note
      has.v = false;
      if (round === 0) { state.live = null; state.next = 'B'; expect(await B.svc.startChatHere(CHAT, { talkOnly: true, filesOn: 'A' })).toBe(true); expect(await mainTalk()).toBe(true); }
    }
  });
});
