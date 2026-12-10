// "Talk here; files stay there", the engine half, through the REAL services (two devices, in-memory relay): a chat whose project is on A is taken by B (which lacks the project) and continued talk-only,
// B's new lines reach A, the chat moves back to A, and A holds every line in order in ONE chat. The app's own parts (sessions) are stand-ins that record how they were asked to start.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 180_000 });
import { cc, nl } from '../../src/main/mesh/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { FILES_BACK_NOTE } from '../../src/main/mesh/talk-only-words';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64';
const CHAT = `claude-code:${SESSION}`;
const PROJECT = '/synthetic/talk-project';   // WHY a path no device has: the world shares one disk, so "has the project" is told by each service's own seam (projectIsHere)

async function setup() {
  W = serviceWorld(['A', 'B']);
  // WHY the seam: A "has" the project, B does not (the test world's devices share one real disk)
  const A = await W.boot('A', { projectIsHere: async () => true }); const B = await W.boot('B', { projectIsHere: async () => false });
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
  const state = { live: 'A' as 'A' | 'B' | null };
  const starts: Array<{ talkOnly?: boolean; note?: string; cwd: string | null; sessionId: string }> = []; const ends: string[] = [];
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && state.live ? 'app-1' : null), chatIdForSession: (s: string) => (s === 'app-1' && state.live ? CHAT : null),
    instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
  } as never);
  const app: MoveHostApp = {
    hasSession: (c) => c === CHAT && state.live !== null, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async (c) => { if (c === CHAT && state.live) { ends.push(state.live); state.live = null; } return { windowId: 7 }; },
    canStart: async () => null,
    startSession: async (a) => { starts.push({ talkOnly: a.talkOnly, note: a.note, cwd: a.cwd, sessionId: a.sessionId }); state.live = starts.length === 1 ? 'B' : 'A'; return true; },
  };
  bindMoveHost(app);
  return { A, B, aFile, bFile, state, starts, ends };
}

describe('talk-only through two real services', () => {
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
});
