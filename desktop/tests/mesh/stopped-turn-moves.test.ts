// A stopped message stays in the chat after a move, shown where and how the old computer showed it (Destin). Two-computer run: a message stopped about 5 s in, before anything had come back, was gone after the move.
// WHY: Claude Code writes NO "[Request interrupted by user]" line when a reply is stopped before anything came back: the file just holds the question (and its attachment and bookkeeping lines), so the rule that looks for that line
// saw nothing to keep and the chat was cut before the question. The shapes below are the line kinds read from the two computers' own files (text made up here), one per way of stopping.
// Each case: the chat stops that way on A, then moves A -> B -> A -> B with nothing typed, through the real services; after every move every line of the stopped turn is in the file Claude resumes, in order,
// and in every device's main copy. Run: nice -n 15 npx vitest run tests/mesh/stopped-turn-moves.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, nl } from '../../src/main/mesh/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { CHAT, rig, stopRig, world } from './move-rig';

afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); setActiveMeshUi(null); await stopRig(); });

type Line = Record<string, unknown>;
/** One turn's lines as Claude Code writes them: each names the one before it. */
function turn(sid: string, tag: string) {
  let last: string | null = null; let n = 0;
  const chained = (o: Line): Buffer => { const uuid = `${tag}-${++n}`; const line = nl({ parentUuid: last, isSidechain: false, ...o, uuid, timestamp: '2026-12-22T04:13:40.000Z', sessionId: sid, cwd: os.tmpdir() }); last = uuid; return line; };
  const msg = `msg_${tag}`;
  return {
    asked: () => chained({ promptId: `p-${tag}`, type: 'user', message: { role: 'user', content: `${tag}: write a very long essay` } }),
    attachment: () => chained({ type: 'attachment', attachment: { type: 'environment' } }),
    thinking: (stop: string | null = null) => chained({ type: 'assistant', message: { id: msg, role: 'assistant', model: 'synthetic-model-1', stop_reason: stop, content: [{ type: 'thinking', thinking: '', signature: 'sig' }] } }),
    text: () => chained({ type: 'assistant', message: { id: msg, role: 'assistant', model: 'synthetic-model-1', stop_reason: null, content: [{ type: 'text', text: `${tag} partial reply: # A History` }] } }),
    toolUse: () => chained({ type: 'assistant', message: { id: msg, role: 'assistant', model: 'synthetic-model-1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `toolu_${tag}`, name: 'Bash', input: { command: 'sleep 60' } }] } }),
    toolStopped: () => chained({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${tag}`, is_error: true, content: 'The tool use was rejected' }] } }),
    interrupt: (forTool = false) => chained({ type: 'user', interruptedMessageId: msg, message: { role: 'user', content: [{ type: 'text', text: forTool ? '[Request interrupted by user for tool use]' : '[Request interrupted by user]' }] } }),
  };
}
/** The lines with no place in the chain that follow a question (as in the run). */
const after = (sid: string): Buffer[] => [nl({ type: 'api-request-blob', sessionId: sid }), nl({ type: 'api-request', sessionId: sid }), nl({ type: 'cost-state', sessionId: sid }), cc.bookkeeping('last-prompt'), nl({ type: 'data-flow-records', sessionId: sid })];
const queued = (operation: string, sid: string): Buffer => nl({ type: 'queue-operation', operation, sessionId: sid, timestamp: '2026-12-22T04:13:41.000Z' });

const SHAPES: Array<[string, (sid: string) => Buffer[]]> = [
  ['before anything came back', (s) => { const t = turn(s, 'S4'); return [t.asked(), t.attachment(), t.attachment(), ...after(s)]; }],
  ['during thinking', (s) => { const t = turn(s, 'TH'); return [t.asked(), t.attachment(), t.thinking(), t.interrupt(), nl({ type: 'file-history-snapshot', sessionId: s })]; }],
  ['after some text', (s) => { const t = turn(s, 'S3'); return [t.asked(), t.attachment(), ...after(s), t.thinking(), t.text(), t.interrupt(), nl({ type: 'file-history-snapshot', sessionId: s })]; }],
  ['after some text, with no line saying it was stopped', (s) => { const t = turn(s, 'NI'); return [t.asked(), t.thinking(), t.text(), ...after(s)]; }],
  ['during a tool call', (s) => { const t = turn(s, 'TU'); return [t.asked(), t.thinking('tool_use'), t.toolUse(), t.toolStopped(), t.interrupt(true)]; }],
  ['with a queued message behind it, itself stopped before anything came back', (s) => { const a = turn(s, 'Q1'); const b = turn(s, 'Q2'); return [a.asked(), a.thinking(), a.text(), queued('enqueue', s), a.interrupt(), queued('dequeue', s), b.asked(), ...after(s)]; }],
  ['twice in a row, both before anything came back', (s) => [turn(s, 'N1').asked(), ...after(s), turn(s, 'N2').asked(), ...after(s)]],
  ['twice in a row, after some text and then before anything', (s) => { const a = turn(s, 'R1'); return [a.asked(), a.text(), a.interrupt(), turn(s, 'R2').asked(), ...after(s)]; }],
];

describe('a stopped message stays in the chat when it moves', () => {
  it.each(SHAPES)('stopped %s: one move and several moves with nothing typed', async (_name, shape) => {
    const { A, B, move, file, turns } = await rig();
    const lines = shape(path.basename(file(), '.jsonl'));
    // the lines that are part of the conversation chain (they carry an id): each must survive, in this order
    const ids = lines.map((l) => (JSON.parse(l.toString('utf8')) as { uuid?: string }).uuid).filter((u): u is string => !!u);
    fs.appendFileSync(file(), Buffer.concat(lines));
    await A.svc.chatFeedPoke();
    expect(turns).toEqual(['tides']);
    const chain = (body: string): string[] => body.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { uuid?: string }).uuid ?? '').filter((u) => ids.includes(u));
    for (const to of [B, A, B]) {
      await move(to);
      expect(chain(fs.readFileSync(file(), 'utf8')), `resumed on ${to.name}`).toEqual(ids);
      await world().inSync(60_000);
      for (const d of [A, B]) {
        const row = (await d.svc.chats()).find((r) => r.chatId === CHAT)!;
        const main = row.versions.find((v) => v.version === row.mainVersion)!;
        expect(chain(Buffer.concat(await d.svc.chatLines(main.version, 0, main.lines)).toString('utf8')), `main copy on ${d.name} after the move to ${to.name}`).toEqual(ids);
      }
    }
  }, 600_000);
});
