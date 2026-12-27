import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
// Fixed by the interim: a file the chat is bound to is its own file (chat-feed), and a move names a copy only when it is not behind the chat's file (service.finalTranscriptOf).
// Replays live run 13 (resumed in place, as every reported session id showed; a big first message so the taker's look at the placed file overlaps its re-pointing, which is what the real 500 KB transcripts did):
// the taker's feed sees the placed file as a SECOND file of the chat (log: chat-in-two-places, kept) and writes it into a separate root copy, so the chat's own copy stops growing and the next taker resumes a stale one. Was: Replays live run 12 (two computers, a chat moved back and forth, four of the moves made mid-reply) through the REAL services, in one process, and asks the only question that matters:
// after every move, is every turn the person has had still in the chat, on every device's screen state (the chat's main version) and in the file the app resumes on the device that runs it now?
//
// WHAT THE STAND-IN FOR CLAUDE CODE DOES: "resume" opens the file the engine placed, appends a few bookkeeping lines of its own to it, and writes every turn into that same file.
// Run: nice -n 15 npx vitest run tests/mesh/move-handover-keeps-lineage.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { moveAsAsked, serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '3d9a1c55-0e42-4b7a-9a10-5f2c8d7e6b01';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

const files = (dir: string): string[] => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : [];
const reply = (sid: string, text: string): Buffer => nl({ type: 'assistant', uuid: `r-${text}`, sessionId: sid, message: { id: `m-${text}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
// parentUuid null and a timestamp, as in a real first line (the list folds copies by those, never by words)
const prompt = (sid: string, text: string): Buffer => cc.user(text, { sessionId: sid, cwd: os.tmpdir(), parentUuid: null, timestamp: '2026-12-13T13:50:31.000Z' });
const marks = (sid: string): Buffer[] => [cc.title(), ...['mode', 'permission-mode', 'session-owner'].map((t) => nl({ type: t, sessionId: sid }))];

describe('a chat resumed in place and moved back and forth keeps every turn', () => {
  it('run 13 replayed (resumed in place): seven turns, seven moves (four mid-reply), and every turn is in the chat everywhere at the end', async () => {
    W = serviceWorld(['A', 'B'], { feedWatch: true });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const hexA = A.svc.status().deviceId; const hexB = B.svc.status().deviceId;
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [hexB];
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [hexA];

    // --- the stand-in for the app and Claude Code (one for both devices: only one runs the chat at a time)
    let runsOn: Dev | null = null; let target: Dev | null = null; let replying = false;
    let file: string | null = null;    // the file Claude Code writes on the device that runs the chat now
    const turns: string[] = [];
    bindMeshHost({ sessionIdForChat: (c: string) => (c === CHAT && runsOn && (/chatInUse/.test(new Error().stack ?? '') ? runsOn === target : true) ? 'app' : null),   // ("is it open HERE" is asked by the target while it places the file: the old device's session does not count)
      chatIdForSession: (s: string) => (s === 'app' && runsOn ? CHAT : null), instanceOf: () => null,
      open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined } as never);
    bindMoveHost({
      // WHY the stack: one stand-in serves both devices and the call carries no device. "Does THIS device run it" is asked by the starting side (ensureRunning, the target) and by the leaving side (everything else, the source).
      hasSession: (c) => c === CHAT && !!runsOn && (/ensureRunning/.test(new Error().stack ?? '') ? runsOn === target : true), replyRunning: () => replying, messageWaiting: () => false, providerOf: () => null,
      endSession: async () => { if (runsOn !== target) { runsOn = null; file = null; } return { windowId: 7 }; },   // (a late end of the OLD session must not end the new one)
      canStart: async () => null,
      // "Resume": the file named by the id the engine placed it under. Claude Code appends its own bookkeeping lines to it and keeps writing there.
      startSession: async (a) => {
        runsOn = target; const f = files((target as Dev).claudeDir).find((x) => path.basename(x) === `${a.sessionId}.jsonl`);
        if (!f) throw new Error(`the engine named session ${a.sessionId} but no such file is on ${(target as Dev).name}`);
        // WHY in place (run 13: every reported session id was the placed file's own name): Claude Code resumes the placed file and appends to it
        fs.appendFileSync(f, Buffer.concat(marks(path.basename(f, '.jsonl')))); file = f;
        await (target as Dev).svc.chatFeedPoke(); return true;
      },
    });

    // --- the person starts the chat on A (turn 1)
    const sid0 = SESSION;
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, `${sid0}.jsonl`); runsOn = A; turns.push('tides');
    fs.writeFileSync(file, Buffer.concat([prompt(sid0, 'Write a note about tides. ' + 'x'.repeat(600_000)), reply(sid0, 'tides'), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName === 'A', 'B lists the chat', 30_000);

    // Claude Code writes a turn into the file it resumed. `midMove`: the person presses "Continue here" while the reply is still being written; the move is refused until it ends.
    const say = async (text: string, midMove?: Dev): Promise<void> => {
      const sid = path.basename(file as string, '.jsonl'); const on = runsOn as Dev;
      fs.appendFileSync(file as string, prompt(sid, `Write about ${text}.`)); replying = true; await on.svc.chatFeedPoke();
      // WHY wait first: the pressing device asks whoever it believes runs the chat; right after a move its view may still name the old host, and then nobody is asked (a test race, seen 1 run in 5)
      if (midMove) await W.until(async () => (await midMove.svc.chats()).find((c) => c.chatId === CHAT)?.hostDeviceName === on.name, `${midMove.name} sees ${on.name} as the host`, 30_000);
      if (midMove) { const r = await moveAsAsked(W, midMove, midMove.svc.status().deviceId, CHAT, `mid-${text}`, `${midMove.name} is refused while ${on.name} writes`, { start: false }); expect(r, JSON.stringify({ r, on: on.name, mid: midMove.name }).slice(0, 600)).toMatchObject({ ok: false, reason: 'reply-running' }); }   // the other device presses "Continue here": the running device says a reply is being written
      fs.appendFileSync(file as string, Buffer.concat([reply(sid, text), cc.turnDuration(), cc.bookkeeping('last-prompt')])); replying = false; turns.push(text);
      await on.svc.chatFeedPoke();
    };
    let presses = 0;
    const move = async (to: Dev): Promise<void> => {
      const from = runsOn as Dev; target = to;
      // (no wait for the other device to catch up: the old host's last writes are still on their way)   // (the other device holds what this one wrote: the real world moves at network speed, this one at the speed of the virtual clock)
      const r = await moveAsAsked(W, from, to.svc.status().deviceId, CHAT, `run13-${++presses}`, `the move to ${to.name} finishes`);
      expect(r, `move to ${to.name}`).toMatchObject({ ok: true });
      await W.until(() => runsOn === to, `the chat runs on ${to.name}`, 60_000);
    };

    // run 12's script: A -> B (trust prompt: nothing written there) -> A (two replies) -> B, then four moves made while an essay was being written
    await move(B);
    await move(A); await say('LAPTOP-A'); await say('LAPTOP-B');
    await move(B);
    await say('clocks', A);  await move(A);
    await say('bridges', B); await move(B);
    await say('rivers', A);  await move(A);
    await say('lamps', B);   await move(B);
    await W.elapse(30_000, 1_000);
    await A.svc.chatFeedPoke(); await B.svc.chatFeedPoke();

    // --- the questions: every turn in the file the app resumes on the device that runs the chat, and on every device's screen state (the chat's main version)
    const missing = (text: string): string[] => turns.filter((t) => !text.includes(`"text":"${t}"`) && !text.includes(`Write a note about ${t}`) && !text.includes(`Write about ${t}.`));
    const hostFile = fs.readFileSync(file as string, 'utf8');
    expect(missing(hostFile), `the file the app resumes on ${(runsOn as Dev).name} (${path.basename(file as string)}, ${hostFile.split('\n').length - 1} lines) lacks turns`).toEqual([]);
    for (const d of [A, B]) {
      const row = (await d.svc.chats()).find((r) => r.chatId === CHAT)!;
      const mainRow = row.versions.find((v) => v.version === row.mainVersion);
      const all = row.versions.map((v) => `${v.version.slice(0, 6)}:${v.lines}${v.version === row.mainVersion ? '*' : ''}`).join(' ');
      expect(mainRow, `${d.name}: the chat has no main copy here (copies: ${all})`).toBeTruthy();
      const body = Buffer.concat(await d.svc.chatLines((mainRow as { version: string }).version, 0, (mainRow as { lines: number }).lines)).toString('utf8');
      expect(missing(body), `${d.name}: the chat's main version (${(mainRow as { lines: number }).lines} lines; all copies: ${all}) lacks turns`).toEqual([]);
    }
  }, 600_000);

  it('a move refused because this device\'s copy is behind its own file moves nothing and leaves every line on both devices; asked again once the copy is current it goes through', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    let runs = true;
    bindMeshHost({ sessionIdForChat: () => (runs ? 'app' : null), chatIdForSession: () => (runs ? CHAT : null), instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined } as never);
    bindMoveHost({ hasSession: () => runs, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => { runs = false; return { windowId: 7 }; }, canStart: async () => null, startSession: async () => true });
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    const body = Buffer.concat([prompt(SESSION, 'q1'), reply(SESSION, 'a1'), cc.turnDuration(), prompt(SESSION, 'q2'), reply(SESSION, 'a2'), cc.turnDuration()]);
    fs.writeFileSync(file, body);
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.lines === 6, 'B holds all six lines', 30_000);
    // the old host's copy is behind its file: the copy it would name is shorter than the file
    const real = A.svc.finalTranscriptOf.bind(A.svc);
    (A.svc as { finalTranscriptOf: unknown }).finalTranscriptOf = async () => { throw new Error('behind'); };
    const refused = await A.svc.moveChatTo(B.svc.status().deviceId, CHAT);
    expect(refused).toMatchObject({ ok: false, reason: 'chat-checking' });
    expect(runs).toBe(true);                                                     // nothing was moved: A still runs the chat
    expect(fs.readFileSync(file)).toEqual(body);                                  // A's file is untouched
    expect((await B.svc.chats()).find((r) => r.chatId === CHAT)).toMatchObject({ lines: 6, hostDeviceName: 'A' });   // B holds every line and is not the host
    (A.svc as { finalTranscriptOf: unknown }).finalTranscriptOf = real;
    const done = await (async () => { let d = false; const p = A.svc.moveChatTo(B.svc.status().deviceId, CHAT).finally(() => { d = true; }); await W.until(() => d, 'the move finishes', 60_000, 250); return p; })();
    expect(done.ok).toBe(true);
  });

  // review of run 14: "behind" used to refuse for ever when nothing made the store catch up (a wedged feed)
  it('a feed that stopped copying does not leave the chat stuck: the move catches the store up from the chat\'s own file and goes through', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    let runs = true;
    bindMeshHost({ sessionIdForChat: () => (runs ? 'app' : null), chatIdForSession: () => (runs ? CHAT : null), instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined } as never);
    bindMoveHost({ hasSession: () => runs, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => { runs = false; return { windowId: 7 }; }, canStart: async () => null, startSession: async () => true });
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([prompt(SESSION, 'q1'), reply(SESSION, 'a1'), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    // the feed wedges: its look-again does nothing, and the chat grows by two turns the store never sees
    (A.svc.chatOwner as { chatFeedPoke: () => Promise<void> }).chatFeedPoke = async () => undefined;
    fs.appendFileSync(file, Buffer.concat([prompt(SESSION, 'q2'), reply(SESSION, 'a2'), cc.turnDuration()]));
    const done = await (async () => { let d = false; const p = A.svc.moveChatTo(B.svc.status().deviceId, CHAT).finally(() => { d = true; }); await W.until(() => d, 'the move finishes', 60_000, 250); return p; })();
    expect(done.ok).toBe(true);
    const taken = (await B.svc.chats()).find((r) => r.chatId === CHAT);
    expect(taken?.lines).toBeGreaterThanOrEqual(6);                              // B holds every line, including the two turns the wedged feed had not copied
  });

  // run 15: the Laptop's Resume list showed the moved chat four times (leftover placed files, fed as chats of their own). Review: only a copy the app itself placed may fold.
  it('a leftover file the app placed folds into the moved chat on BOTH devices (stamped when copied); a real fork of the chat stays visible; nothing is deleted', async () => {
    W = serviceWorld(['A', 'B']);
    let A = await W.boot('A'); let B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    let runs = true;
    bindMeshHost({ sessionIdForChat: () => (runs ? 'app' : null), chatIdForSession: () => (runs ? CHAT : null), instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined } as never);
    bindMoveHost({ hasSession: () => runs, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => { runs = false; return { windowId: 7 }; }, canStart: async () => null, startSession: async () => true });
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    const lines = [prompt(SESSION, 'q1'), reply(SESSION, 'a1'), cc.turnDuration(), prompt(SESSION, 'q2'), reply(SESSION, 'a2'), cc.turnDuration()];
    fs.writeFileSync(file, Buffer.concat(lines));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.lines === 6, 'B holds the chat', 30_000);
    const done = await (async () => { let d = false; const p = A.svc.moveChatTo(B.svc.status().deviceId, CHAT).finally(() => { d = true; }); await W.until(() => d, 'the move finishes', 60_000, 250); return p; })();
    expect(done.ok).toBe(true);
    // leftovers: older placed files of the chat under other session ids, each with the placement journal the app writes; and a REAL fork (a prefix with the same ids, but never placed by the app)
    const STRAY_A = '11111111-2222-4333-8444-555555555555'; const STRAY_B = '66666666-7777-4888-9999-000000000000'; const FORK = 'cccccccc-1111-4222-8333-444444444444';
    const dirB = path.join(B.claudeDir, '-synthetic-project'); fs.mkdirSync(dirB, { recursive: true });
    const journal = (D: Dev, name: string, id: string, dest: string, at = 1): void => { const d = path.join(D.dir, 'mesh', 'placed'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ v: 1, chat: CHAT, takeover: name, newId: id, dest, keptFile: file, stage: 'placed', at })); };   // (the NEWEST journal is the chat's own file; older ones are the leftovers)
    journal(A, '1'.repeat(40), STRAY_A, path.join(dir, `${STRAY_A}.jsonl`), Date.parse('2026-12-13T13:00:00Z')); journal(B, '2'.repeat(40), STRAY_B, path.join(dirB, `${STRAY_B}.jsonl`));
    journal(A, '3'.repeat(40), SESSION, file, Date.parse('2026-12-13T14:00:00Z'));   // (the old file stopped being the chat's at 14:00; its stopped tail, written at 13:50, existed then)
    fs.writeFileSync(path.join(dirB, `${SESSION}.jsonl`), Buffer.concat(lines)); journal(B, '4'.repeat(40), SESSION, path.join(dirB, `${SESSION}.jsonl`), 2);
    fs.writeFileSync(path.join(dir, `${STRAY_A}.jsonl`), Buffer.concat(lines.slice(0, 3)));
    fs.writeFileSync(path.join(dirB, `${STRAY_B}.jsonl`), Buffer.concat(lines.slice(0, 6)));
    fs.writeFileSync(path.join(dir, `${FORK}.jsonl`), Buffer.concat(lines.slice(0, 3)));
    await W.stop('A'); await W.stop('B'); A = await W.boot('A'); B = await W.boot('B');
    await A.svc.chatFeedPoke(); await B.svc.chatFeedPoke();
    await W.until(async () => (await A.svc.chats()).length >= 4 && (await B.svc.chats()).length >= 4, 'the leftovers and the fork are in both stores', 60_000);
    expect(A.svc.leftoverSessionsOf(CHAT), 'the older placed file is a leftover, the bound one is not').toEqual([STRAY_A]);
    expect(B.svc.leftoverSessionsOf(CHAT)).toEqual([STRAY_B]);
    // the Resume list hides a leftover only while it holds nothing the chat's own file lacks (review): both are plain prefixes now; after the person resumes one and writes a NEW message in it, it is shown again
    expect(await A.svc.hideableLeftoversOf(CHAT), 'a plain older copy is hidden').toEqual([STRAY_A]);
    // run 18: the cut-off turn of a stopped prompt (the prompt, its partial reply, the interrupt line) is dropped by a move on purpose and kept in the older file; that is not "a message the chat lacks"
    fs.appendFileSync(path.join(dir, `${STRAY_A}.jsonl`), Buffer.concat([prompt(SESSION, 'stopped'), cc.block('partial', null), cc.interrupt()]));
    expect(await A.svc.hideableLeftoversOf(CHAT), 'a stopped turn after the last finished reply does not show the old file as a second chat').toEqual([STRAY_A]);
    // review round 2: an unchanged file is not read again on the next refresh (size and modified time are the proof it is the same)
    const reads = vi.spyOn(fs.promises, 'readFile'); await A.svc.hideableLeftoversOf(CHAT); const first = reads.mock.calls.length;
    await A.svc.hideableLeftoversOf(CHAT); await A.svc.hideableLeftoversOf(CHAT);
    expect(reads.mock.calls.length, 'two more looks at unchanged files read nothing').toBe(first); reads.mockRestore();
    // review round 2: a prompt typed into the resumed old file AFTER the move, which never finishes, still keeps its row (only the tail that existed when the file stopped being the chat's is hidden)
    fs.appendFileSync(path.join(dir, `${STRAY_A}.jsonl`), cc.user('typed later, never answered', { sessionId: SESSION, timestamp: new Date().toISOString() }));
    expect(await A.svc.hideableLeftoversOf(CHAT), 'an unfinished prompt written after the move is shown').toEqual([]);
    fs.writeFileSync(path.join(dir, `${STRAY_A}.jsonl`), Buffer.concat([...lines.slice(0, 3), prompt(SESSION, 'stopped'), cc.block('partial', null), cc.interrupt()]));
    fs.appendFileSync(path.join(dir, `${STRAY_A}.jsonl`), Buffer.concat([prompt(SESSION, 'typed after the move'), reply(SESSION, 'answered'), cc.turnDuration()]));
    expect(await A.svc.hideableLeftoversOf(CHAT), 'a leftover with a new FINISHED turn is not hidden').toEqual([]);
    // run 19c: a file made by a move ends right at its reply, with no line confirming it; a turn only that file holds must still keep its row
    fs.writeFileSync(path.join(dir, `${STRAY_A}.jsonl`), Buffer.concat([...lines.slice(0, 3), prompt(SESSION, 'only here'), reply(SESSION, 'only-here')]));
    expect(await A.svc.hideableLeftoversOf(CHAT), 'a leftover holding a finished, unconfirmed turn the chat lacks is not hidden').toEqual([]);
    // an older file that cannot be read may hold anything: it keeps its row, and the chat says which one cannot be read
    if (process.platform !== 'win32') {
      const stray = path.join(dir, `${STRAY_A}.jsonl`); fs.writeFileSync(stray, Buffer.concat(lines.slice(0, 3))); fs.chmodSync(stray, 0);
      expect(await A.svc.hideableLeftoversOf(CHAT), 'not hidden').toEqual([]);
      expect(await A.svc.unreadableLeftoversOf(CHAT)).toEqual([STRAY_A]);
      expect((await new MeshDevicesUi(A.svc).chatFacts())?.find((f) => f.chatId === CHAT)?.unreadable).toEqual([STRAY_A]);
      fs.chmodSync(stray, 0o600);
    }
    for (const D of [A, B]) {
      const shown = (await D.svc.chatList()).map((r) => r.chatId).sort();
      expect(shown, 'the chat and the real fork, not the placed leftovers').toEqual([CHAT, `claude-code:${FORK}`].sort());
      expect((await D.svc.chats()).length, 'the leftovers are still in the store').toBeGreaterThanOrEqual(4);   // nothing deleted
    }
  });
});
