// "No folder" is one thing on every device: a chat made there moves with no question and runs in the arriving device's own No folder, through two real services (in-memory relay).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 180_000 });
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { withMeshChats } from '../../src/main/mesh-lists';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '7c2e9a14-1f0b-4d35-8a21-6b9c4e0d5f77';
const CHAT = `claude-code:${SESSION}`;

describe('a chat with no project moves between two real devices', () => {
  it('runs in each device\'s own No folder, is never "project missing", and keeps that on the way back', async () => {
    W = serviceWorld(['alice', 'bob']);
    const A = await W.boot('alice', { files: { env: { YOUCODED_MESH_FILES: '1' } } }); const B = await W.boot('bob', { files: { env: { YOUCODED_MESH_FILES: '1' } } });
    await A.svc.createSet(); await W.pair('alice', 'bob');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    // the world's userData is each device's own folder, so the two No folder paths differ, as with two user names
    const aNone = path.join(A.dir, 'No folder'); const bNone = path.join(B.dir, 'No folder');
    fs.mkdirSync(aNone, { recursive: true });
    const aFile = path.join(A.claudeDir, ccProjectSlug(aNone), `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(aFile), { recursive: true });
    fs.writeFileSync(aFile, Buffer.concat([cc.user('first question', { sessionId: SESSION, cwd: aNone }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.localProjectFolder(aNone)) === bNone, 'B knows the chat is in No folder', 30_000);
    // WHY removed: the two pretend devices share a disk, and a real arriving computer does not have the other one's folder
    fs.rmSync(aNone, { recursive: true });
    fs.rmSync(bNone, { recursive: true, force: true });
    const row = (await B.svc.chats()).find((r) => r.chatId === CHAT)!;
    expect(await B.svc.projectIsHereFor(row.project!)).toBe(true);
    expect(fs.statSync(bNone).isDirectory()).toBe(true);   // made when missing
    expect(await B.svc.projectNeedsSync(row)).toBe(false);

    const starts: Array<{ talkOnly?: boolean; cwd: string | null }> = []; const state = { live: true };
    bindMeshHost({
      sessionIdForChat: () => (state.live ? 'app-1' : null), chatIdForSession: () => (state.live ? CHAT : null),
      instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
    } as never);
    bindMoveHost({
      hasSession: () => state.live, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
      endSession: async () => { state.live = false; return { windowId: 7 }; }, canStart: async () => null, signInRefusal: async () => null,
      startSession: async (a) => { starts.push({ talkOnly: a.talkOnly, cwd: a.cwd }); state.live = true; return true; },
    } satisfies MoveHostApp);
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B has the chat', 30_000);
    expect(await B.svc.startChatHere(CHAT)).toBe(true);
    expect(starts.at(-1)).toEqual({ talkOnly: undefined, cwd: bNone });
    // the chat's file sits where a resume in B's No folder looks for it
    expect(fs.existsSync(path.join(B.claudeDir, ccProjectSlug(bNone), `${SESSION}.jsonl`))).toBe(true);
    // and the Resume list files it under B's No folder, not a second group named by A's path
    setActiveMeshUi(new MeshDevicesUi(B.svc));
    const own = { sessionId: SESSION, name: 'first question', projectSlug: ccProjectSlug(bNone), projectPath: aNone, lastModified: 1, size: 1, provider: 'claude' as const };   // as this device's own scan reads the moved file
    expect((await withMeshChats(Promise.resolve([own]))).find((r) => r.sessionId === SESSION)).toMatchObject({ projectPath: bNone });

    // Resume on B: the list hands over the path the chat records (A's); the start gate's own three questions
    const ui = new MeshDevicesUi(B.svc);
    expect(await ui.chatElsewhere('claude-code', SESSION)).toBeNull();
    expect(await ui.localFolder(aNone)).toBe(bNone);
    const plan = await ui.startPlanFor('claude-code', SESSION, fs.existsSync(bNone));
    expect(plan && ('refuse' in plan || plan.talkOnly)).toBeFalsy();

    // and back: B wrote a turn in ITS No folder, A takes the chat again and runs it in its own
    fs.appendFileSync(path.join(B.claudeDir, ccProjectSlug(bNone), `${SESSION}.jsonl`), Buffer.concat([cc.user('second question', { sessionId: SESSION, cwd: bNone }), cc.block('c2', 'end_turn', 'text', { sessionId: SESSION }), nl({ type: 'system', subtype: 'turn_duration', durationMs: 7 })]));
    await B.svc.chatFeedPoke();
    await W.until(async () => { const r = (await A.svc.chats()).find((x) => x.chatId === CHAT); return r?.versions[0]?.replyEnds === 2; }, 'A holds what B wrote', 30_000);
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    fs.rmSync(aNone, { recursive: true, force: true });
    await A.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => A.svc.hostStatus(CHAT)?.outcome === 'placed', 'A has the chat again', 30_000);
    expect(await A.svc.startChatHere(CHAT)).toBe(true);
    expect(starts.at(-1)).toEqual({ talkOnly: undefined, cwd: aNone });
  });


  it('"Continue here" from a computer that is switched off starts it in this device\'s No folder', async () => {
    W = serviceWorld(['alice', 'bob']);
    const A = await W.boot('alice', { files: { env: { YOUCODED_MESH_FILES: '1' } } }); const B = await W.boot('bob', { files: { env: { YOUCODED_MESH_FILES: '1' } } });
    await A.svc.createSet(); await W.pair('alice', 'bob');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const aNone = path.join(A.dir, 'No folder'); const bNone = path.join(B.dir, 'No folder');
    const file = path.join(A.claudeDir, ccProjectSlug(aNone), `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat([cc.user('first question', { sessionId: SESSION, cwd: aNone }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.lines === 3 && (await B.svc.localProjectFolder(aNone)) === bNone, 'B holds the chat', 30_000);
    await W.stop('alice');
    await W.until(async () => !(await B.svc.devicesOnline()).includes(A.svc.status().deviceId), 'B sees A off', 120_000);
    fs.rmSync(bNone, { recursive: true, force: true });
    bindMoveHost({
      hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
      endSession: async () => ({ windowId: 7 }), canStart: async () => null, signInRefusal: async () => null,
      startSession: async () => true,
    } satisfies MoveHostApp);
    // the answer is what the window then resumes: this device's folder, with its file where that resume looks
    const r = await W.during(new MeshDevicesUi(B.svc).continueHere({ chatId: CHAT }), 'Continue here answers');
    expect(r).toMatchObject({ ok: true, sessionId: SESSION, resume: { projectPath: bNone, projectSlug: ccProjectSlug(bNone) } });
    expect(fs.existsSync(path.join(B.claudeDir, ccProjectSlug(bNone), `${SESSION}.jsonl`))).toBe(true);
  });
});
