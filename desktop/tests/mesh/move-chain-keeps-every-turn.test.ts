// Replays live run 12 (two computers, a chat moved back and forth, four of the moves made mid-reply) through the REAL services, in one process, and asks the only question that matters:
// after every move, is every turn the person has had still in the chat, on every device's screen state (the chat's main version) and in the file the app resumes on the device that runs it now?
// The stand-in for the app and Claude Code is move-rig.ts.
// Run: nice -n 15 npx vitest run tests/mesh/move-chain-keeps-every-turn.test.ts   (from desktop/)
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { bindMeshHost, bindMeshWatcher, shouldReportTranscriptStart } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { serviceWorld } from './service-world';
import { descendsFrom } from '../../src/main/mesh/transcript-place';
import { loadAdoptions, saveAdoption } from '../../src/main/mesh/become-host';
import { realFs } from '../../src/main/mesh/store/fsio';
import { tmp } from './helpers';
import { CHAT, SESSION, files, prompt, reply, rig, stopRig, world, type Dev } from './move-rig';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); await stopRig(); });

describe('a chat moved back and forth keeps every turn', () => {
  it('run 12 replayed: seven turns, seven moves (four mid-reply), and every turn is in the chat everywhere at the end', async () => {
    const { A, B, turns, say, move, runsOn, file } = await rig();
    W = world();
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
    const hostFile = fs.readFileSync(file(), 'utf8');
    expect(missing(hostFile), `the file the app resumes on ${runsOn().name} (${path.basename(file())}, ${hostFile.split('\n').length - 1} lines) lacks turns`).toEqual([]);
    for (const d of [A, B]) {
      const row = (await d.svc.chats()).find((r) => r.chatId === CHAT)!;
      const mainRow = row.versions.find((v) => v.version === row.mainVersion);
      const all = row.versions.map((v) => `${v.version.slice(0, 6)}:${v.lines}${v.version === row.mainVersion ? '*' : ''}`).join(' ');
      expect(mainRow, `${d.name}: the chat has no main copy here (copies: ${all})`).toBeTruthy();
      const body = Buffer.concat(await d.svc.chatLines((mainRow as { version: string }).version, 0, (mainRow as { lines: number }).lines)).toString('utf8');
      expect(missing(body), `${d.name}: the chat's main version (${(mainRow as { lines: number }).lines} lines; all copies: ${all}) lacks turns`).toEqual([]);
    }
  }, 600_000);

  // WHY (two-computer run 19c): a move cut the copy right after the last reply, leaving off the two lines Claude Code writes to mark it finished. A chat moved again BEFORE any new message
  // was then read as ending one turn earlier, and the next device resumed without the person's last message and its reply.
  const lost = (text: string, turns: string[]): string[] => turns.filter((t) => !text.includes(`"text":"${t}"`));
  it('moves with no new message between them keep the last turn (there, back, there, back)', async () => {
    const { A, B, turns, say, move, resumed, runsOn } = await rig();
    W = world();
    await say('clocks'); await say('bridges');
    for (const [i, to] of [B, A, B, A, B, A].entries()) {
      await move(to);
      expect(lost(resumed(), turns), `move ${i + 1}, to ${to.name} (runs on ${runsOn().name})`).toEqual([]);
    }
    // and the other way round: the device that received the chat writes, then it goes to and fro untouched
    await move(B); await say('rivers');
    for (const [i, to] of [A, B, A, B].entries()) {
      await move(to);
      expect(lost(resumed(), turns), `after B's turn, move ${i + 1}, to ${to.name}`).toEqual([]);
    }
  }, 600_000);

  it('a chain across three devices with no new message keeps the last turn on a device that never had the chat open', async () => {
    const { all, turns, say, move, resumed } = await rig(['A', 'B', 'C']);
    W = world();
    const [A, B, C] = all;
    await say('clocks');
    for (const to of [B, C, A, C, B]) {
      await move(to);
      expect(lost(resumed(), turns), `moved to ${to.name}`).toEqual([]);
    }
  }, 600_000);

  it('the file a resumed session writes into is remembered across a restart, the newest per chat', async () => {
    const dir = tmp('adopted-');
    await saveAdoption(realFs, dir, { v: 1, chat: CHAT, file: '/x/one.jsonl', at: 1 });
    await saveAdoption(realFs, dir, { v: 1, chat: CHAT, file: '/x/two.jsonl', at: 2 });
    expect(await loadAdoptions(realFs, dir)).toEqual([{ v: 1, chat: CHAT, file: '/x/two.jsonl', at: 2 }]);
  });

});

describe('the report of the file a resumed session writes is checked before the chat is bound to it', () => {
  // B takes the chat over and has the placed file; each case then reports a file the way the SessionStart hook would
  async function movedToB() {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([prompt(SESSION, 'Write a note about tides.'), reply(SESSION, 'tides'), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName === 'A', 'B lists the chat', 30_000);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'B placed the chat', 30_000);
    const placed = (B.svc.hostStatus(CHAT) as { file: string }).file;
    const fork = (body: Buffer, where = path.dirname(placed)): string => { const f = path.join(where, `${randomUUID()}.jsonl`); fs.mkdirSync(where, { recursive: true }); fs.writeFileSync(f, body); return f; };
    return { A, B, placed, fork, extra: (): Buffer => Buffer.concat([prompt('x', 'more'), reply('x', 'more')]) };
  }
  const boundTo = (B: Dev): string | null => B.svc.placedSessionOf(CHAT);

  it('a real fork of the placed file is bound', async () => {
    const { B, placed, fork, extra } = await movedToB();
    const f = fork(Buffer.concat([fs.readFileSync(placed), extra()]));
    await B.svc.adoptSessionFile(placed, f);
    expect(boundTo(B)).toBe(path.basename(f, '.jsonl'));
  });
  it('a path outside the Claude chat folders is not bound', async () => {
    const { B, placed, fork, extra } = await movedToB();
    const f = fork(Buffer.concat([fs.readFileSync(placed), extra()]), path.join(B.dir, 'elsewhere'));
    await B.svc.adoptSessionFile(placed, f);
    expect(boundTo(B)).not.toBe(path.basename(f, '.jsonl'));
  });
  it('a file in another project folder is not bound', async () => {
    const { B, placed, fork, extra } = await movedToB();
    const f = fork(Buffer.concat([fs.readFileSync(placed), extra()]), path.join(B.claudeDir, '-another-project'));
    await B.svc.adoptSessionFile(placed, f);
    expect(boundTo(B)).not.toBe(path.basename(f, '.jsonl'));
  });
  it('another conversation of the same project (an in-session /resume, a second chat) is not bound and its own chat is left alone', async () => {
    const { B, placed, fork } = await movedToB();
    const other = fork(Buffer.concat([prompt('other', 'a different conversation'), reply('other', 'other')]));
    await B.svc.chatFeedPoke();
    await B.svc.adoptSessionFile(placed, other);
    expect(boundTo(B)).not.toBe(path.basename(other, '.jsonl'));
    expect((await B.svc.chats()).some((r) => r.chatId === `claude-code:${path.basename(other, '.jsonl')}`)).toBe(true);
  });
  it('a report that names a file the chat is not on is ignored', async () => {
    const { B, fork, extra } = await movedToB();
    const unrelated = fork(extra()); const f = fork(Buffer.concat([fs.readFileSync(unrelated), extra()]));
    await B.svc.adoptSessionFile(unrelated, f);
    expect(boundTo(B)).not.toBe(path.basename(f, '.jsonl'));
  });
  it('only a session\'s first start as a resume is reported: an in-session resume or /clear never is', () => {
    const base = { hook: 'SessionStart', source: 'resume', firstStart: true, startedOn: '/p/a.jsonl' };
    expect(shouldReportTranscriptStart(base)).toBe(true);
    expect(shouldReportTranscriptStart({ ...base, firstStart: false })).toBe(false);   // Claude Code's own Resume list inside the terminal
    expect(shouldReportTranscriptStart({ ...base, source: 'clear' })).toBe(false);
    expect(shouldReportTranscriptStart({ ...base, source: 'startup' })).toBe(false);
    expect(shouldReportTranscriptStart({ ...base, startedOn: null })).toBe(false);
    expect(shouldReportTranscriptStart({ ...base, hook: 'Stop' })).toBe(false);
  });
});

// WHY structural fixtures: the shape measured on the real run 10/11/12 transcripts (structure only, placeholder text). A real resume keeps the copied lines byte-for-byte (old session id and uuids stay), then adds
// its own; but it can stop short of the start file's trailing tail lines, so the two files agree on most, not all, of the start file.
describe('what counts as a resume of a file', () => {
  const line = (o: Record<string, unknown>): string => JSON.stringify(o) + '\n';
  const S = 'aaaaaaaa-0000-4000-8000-000000000001'; const T = 'bbbbbbbb-0000-4000-8000-000000000002';
  const body = [line({ type: 'user', uuid: 'u1', sessionId: S, message: { content: 'q1' } }), line({ type: 'assistant', uuid: 'u2', parentUuid: 'u1', sessionId: S }), line({ type: 'attachment', uuid: 'u3', parentUuid: 'u2', sessionId: S }), line({ type: 'last-prompt', sessionId: S }), line({ type: 'ai-title', sessionId: S })];
  const tail = [line({ type: 'system', subtype: 'stop_hook_summary', uuid: 'u4', parentUuid: 'u3', sessionId: S }), line({ type: 'system', subtype: 'turn_duration', uuid: 'u5', parentUuid: 'u4', sessionId: S })];
  const write = (name: string, lines: string[]): string => { const f = path.join(tmp('descent-'), name); fs.writeFileSync(f, lines.join('')); return f; };
  it('a real fork keeps the copied lines unchanged and may lack the start file\'s tail', async () => {
    const start = write('a.jsonl', [...body, ...tail]);
    const fork = write('b.jsonl', [...body, line({ type: 'user', uuid: 'n1', sessionId: T }), line({ type: 'assistant', uuid: 'n2', parentUuid: 'n1', sessionId: T })]);
    expect(await descendsFrom(start, fork)).toBe(true);
  });
  it('a fork that is the start file plus more is a resume', async () => {
    const start = write('a.jsonl', body);
    expect(await descendsFrom(start, write('b.jsonl', [...body, line({ type: 'user', uuid: 'n1', sessionId: T })]))).toBe(true);
  });
  // review of run 14: the old window read stopped at 1 MiB, so a first prompt longer than that made every resume look unrelated
  it('a first line longer than a megabyte still compares: its resume is a resume, another conversation with a long first line is not', async () => {
    const big = line({ type: 'user', uuid: 'u1', sessionId: S, message: { content: 'x'.repeat(1_500_000) } });
    const start = write('a.jsonl', [big, ...body.slice(1)]);
    expect(await descendsFrom(start, write('b.jsonl', [big, ...body.slice(1), line({ type: 'user', uuid: 'n1', sessionId: T })]))).toBe(true);
    const other = line({ type: 'user', uuid: 'u1', sessionId: S, message: { content: 'y'.repeat(1_500_000) } });
    expect(await descendsFrom(start, write('c.jsonl', [other, ...body.slice(1)]))).toBe(false);
  });
  it('another conversation, a missing file or an empty start file is not', async () => {
    const start = write('a.jsonl', [...body, ...tail]);
    expect(await descendsFrom(start, write('b.jsonl', [line({ type: 'user', uuid: 'z1', sessionId: T }), ...body.slice(1)]))).toBe(false);
    expect(await descendsFrom(start, path.join(path.dirname(start), 'missing.jsonl'))).toBe(false);
    expect(await descendsFrom(write('e.jsonl', []), write('f.jsonl', body))).toBe(false);
  });
});

