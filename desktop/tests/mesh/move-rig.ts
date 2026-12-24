// The stand-in for the app and Claude Code that moves a chat between real services (moved here from move-chain-keeps-every-turn.test.ts so other move tests share it).
//
// WHAT IT DOES (what two-computer run 12 showed): "resume" opens the file the engine placed (named by the session id the engine gave), copies it under a FRESH session id with a few bookkeeping
// lines of its own, and writes every turn into the copy; the app then says which file the session writes (the SessionStart hook's report).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost, notifyTranscriptStart } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
export const stopRig = async (): Promise<void> => { await W?.stopAll(); };
export const world = (): ReturnType<typeof serviceWorld> => W;
export const SESSION = '3d9a1c55-0e42-4b7a-9a10-5f2c8d7e6b01';
export const CHAT = `claude-code:${SESSION}`;
export type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

export const files = (dir: string): string[] => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : [];
export const reply = (sid: string, text: string): Buffer => nl({ type: 'assistant', uuid: `r-${text}`, sessionId: sid, message: { id: `m-${text}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
export const prompt = (sid: string, text: string): Buffer => cc.user(text, { sessionId: sid, cwd: os.tmpdir() });
export const marks = (sid: string): Buffer[] => [cc.title(), ...['mode', 'permission-mode', 'session-owner'].map((t) => nl({ type: t, sessionId: sid }))];

/** Real services plus a stand-in for the app and Claude Code, with turn 1 ("tides") already had on A. */
export async function rig(names: string[] = ['A', 'B']) {
    W = serviceWorld(names, { feedWatch: true });
    const all: Dev[] = []; for (const n of names) all.push(await W.boot(n));
    const [A, B] = all;
    await A.svc.createSet(); for (const n of names.slice(1)) await W.pair('A', n);
    await W.until(() => all.every((d) => d.svc.status().rosterCount >= names.length + 1), 'all know all', 60_000);
    for (const d of all) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => all.filter((x) => x !== d).map((x) => x.svc.status().deviceId);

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
        // WHY a NEW file (Claude Code's real behaviour on resume, seen in run 12: the session it reports after "resume" is never the one the engine named): it copies the resumed file under a fresh session id,
        // and every turn from then on goes into the copy. The placed file is left exactly as it was.
        const fresh = path.join(path.dirname(f), `${randomUUID()}.jsonl`); const sid = path.basename(fresh, '.jsonl');
        fs.writeFileSync(fresh, Buffer.concat([fs.readFileSync(f), ...marks(sid)]));
        file = fresh; notifyTranscriptStart({ desktopId: 'app', claudeId: sid, file: fresh, startedOn: f });   // (what the app's SessionStart hook says)
        await (target as Dev).svc.chatFeedPoke(); return true;
      },
    });

    // --- the person starts the chat on A (turn 1)
    const sid0 = SESSION;
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, `${sid0}.jsonl`); runsOn = A; turns.push('tides');
    fs.writeFileSync(file, Buffer.concat([prompt(sid0, 'Write a note about tides.'), reply(sid0, 'tides'), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName === 'A', 'B lists the chat', 30_000);

    // Claude Code writes a turn into the file it resumed. `midMove`: the person presses "Continue here" while the reply is still being written; the move is refused until it ends.
    const say = async (text: string, midMove?: Dev): Promise<void> => {
      const sid = path.basename(file as string, '.jsonl'); const on = runsOn as Dev;
      fs.appendFileSync(file as string, prompt(sid, `Write about ${text}.`)); replying = true; await on.svc.chatFeedPoke();
      // WHY in sync first: the device that asks has just taken part in a move; the real world hears the takeover at network speed, this one at the speed of the virtual clock (the hand-over is control traffic that must settle too)
      if (midMove) { await W.inSync(60_000); await W.until(async () => (await midMove.svc.chats()).find((x) => x.chatId === CHAT)?.hostDeviceName === on.name, `${midMove.name} has heard that ${on.name} runs the chat`, 60_000); const r = await midMove.svc.moveChatTo(midMove.svc.status().deviceId, CHAT, false, undefined, { start: false }); expect(r).toMatchObject({ ok: false, reason: 'reply-running' }); }   // the other device presses "Continue here": the running device says a reply is being written
      fs.appendFileSync(file as string, Buffer.concat([reply(sid, text), cc.turnDuration(), cc.bookkeeping('last-prompt')])); replying = false; turns.push(text);
      await on.svc.chatFeedPoke();
    };
    let presses = 0;
    const move = async (to: Dev): Promise<void> => {
      const from = runsOn as Dev; target = to;
      await W.inSync(60_000);   // (the other device holds what this one wrote: the real world moves at network speed, this one at the speed of the virtual clock)
      // WHY the clock is moved while the move runs: a refusal that is retried ("still checking") waits on the virtual clock, which stands still while the test only awaits the call
      // WHY asked again, as the screen does (continue-wait.ts): 30 virtual seconds pass in about a quarter of a real one here, so a busy machine's disk is enough for "still arriving"
      const press = `rig-${++presses}`; let r!: Awaited<ReturnType<typeof from.svc.moveChatTo>>;
      for (let ask = 0; ask < 20; ask++) {
        let done = false; const mp = from.svc.moveChatTo(to.svc.status().deviceId, CHAT, false, undefined, { press }).finally(() => { done = true; });
        await W.until(() => done, `the move to ${to.name} finishes`, 120_000, 250); r = await mp;
        if (r.ok || r.reason !== 'chat-arriving') break;
        expect(runsOn, `"still arriving": the chat stays where it was`).toBe(from);
        await W.elapse(2_000, 500);
      }
      expect(r, `move to ${to.name}`).toMatchObject({ ok: true });
      await W.until(() => runsOn === to, `the chat runs on ${to.name}`, 60_000);
    };

    /** Every turn so far is in the file the app resumes now (what Claude remembers and the person reads). */
    const resumed = (): string => fs.readFileSync(file as string, 'utf8');
    return { A, B, all, turns, say, move, resumed, runsOn: () => runsOn as Dev, file: () => file as string };
}

