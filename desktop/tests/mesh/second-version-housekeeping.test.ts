// A copy is a second version only if it holds something a person would miss: a message, a reply or a part of one, a tool call or its result.
// Seen on two real computers: a reply finished, its device went away, the chat was continued elsewhere, and the old copy (two bookkeeping lines
// longer) came back as "Second version".
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, native, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { wouldBeMissed } from '../../src/main/mesh/entry-copy';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '6a3f9d20-1b4c-4e8a-b5d7-2c9e0f1a7b45';
type Kind = 'claude-code' | 'native' | 'antigravity';
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const ccLine = (o: Record<string, unknown>): Buffer => nl({ sessionId: SESSION, ...o });
const header = nl({ v: 1, sessionId: SESSION, cwd: '/synthetic/project', createdAt: 1 });
const ours = [header, native.user('question 1'), native.text('answer 1'), native.complete()];
/** A finished exchange, and what the program writes around it that nobody would miss. */
const CASES: Record<Kind, { talk: Buffer[]; extra: Buffer[]; half: Buffer[]; typed: Buffer[] }> = {
  'claude-code': {
    talk: [cc.user('question 1', { sessionId: SESSION }), cc.block('h1', 'end_turn', 'text', { sessionId: SESSION })],
    extra: [ccLine({ type: 'system', subtype: 'stop_hook_summary', uuid: 's1' }), cc.turnDuration(), ccLine({ type: 'attachment', uuid: 'a1', attachment: { type: 'hook_additional_context' } })],
    half: [cc.user('half 2', { sessionId: SESSION }), cc.block('u2', 'tool_use', 'tool_use', { sessionId: SESSION })],
    typed: [cc.user('typed and never answered', { sessionId: SESSION })],
  },
  native: { talk: ours, extra: [native.modelSwitch(), nl({ type: 'subagent-usage', uuid: 'su1', data: {} })], half: [native.user('half 2'), native.toolUse()], typed: [native.user('typed and never answered')] },
  antigravity: { talk: ours, extra: [nl({ type: 'agy-set', set: { title: 't' }, at: 1 }), nl({ type: 'agy-ignore', uuid: 'none', at: 2 })], half: [native.user('half 2'), native.toolUse()], typed: [native.user('typed and never answered')] },
};

// What Claude Code 2.1.358 writes on Windows after the last reply, while it closes (the shapes a real computer wrote; the text is made up).
const system = (subtype: string, more: object = {}): Buffer => ccLine({ type: 'system', subtype, uuid: `y-${subtype}`, version: '2.1.358', ...more });
const attached = (type: string): Buffer => ccLine({ type: 'attachment', uuid: `a-${type}`, version: '2.1.358', attachment: { type } });
const plain = (type: string): Buffer => ccLine({ type });
const CLOSING: Buffer[] = [
  attached('prompt_snapshot'), plain('last-prompt'), plain('mode'), plain('permission-mode'), plain('atis-latch'), plain('api-request-route'),
  system('stop_hook_summary', { hookCount: 1 }), system('turn_duration', { durationMs: 822, messageCount: 25 }), plain('cost-state'), plain('data-flow-records'),
  plain('session-owner'), plain('ai-title'), plain('pr-link'), system('away_summary', { content: 'a recap' }),
  attached('hook_success'), attached('hook_additional_context'), attached('total_tokens_reminder'), attached('environment'), attached('model'), attached('auto_mode'),
  attached('deferred_tools_delta'), attached('agent_listing_delta'), attached('mcp_instructions_delta'), attached('skill_listing'),
];
describe('lines Claude Code writes while closing', () => {
  it('none of them is something a person would miss', () => {
    expect(CLOSING.filter(wouldBeMissed).map(String)).toEqual([]);
  });
  it('what a person or the assistant made still counts, and so does a kind nobody knows', () => {
    const real = [cc.user('typed', { sessionId: SESSION }), cc.block('r', 'end_turn', 'text', { sessionId: SESSION }), attached('file'), attached('queued_command'), system('local_command'), system('a-new-kind'), plain('a-new-kind'), attached('a_new_kind')];
    expect(real.filter((l) => !wouldBeMissed(l)).map(String)).toEqual([]);
  });
  it('an old copy that is longer only in them is not listed, and one with a message of its own still is', async () => {
    const quiet = await carriedOn('claude-code', CLOSING);
    expect(await quiet.versions()).toEqual([1, 1]);
    await W.stopAll();
    const said = await carriedOn('claude-code', CLOSING, CASES['claude-code'].typed);
    expect(await said.versions()).toEqual([2, 2]);
  }, 240_000);
});

const dirOf = (d: Dev, kind: Kind): string => ({ 'claude-code': d.claudeDir, native: d.nativeDir, antigravity: d.agyDir })[kind];

/** A runs the chat and holds `after` beyond what B had at the takeover's point; B carries it on and says one more thing; A comes back. */
async function carriedOn(kind: Kind, after: Buffer[], unsent: Buffer[] = []) {
  const c = CASES[kind]; const chat = `${kind}:${SESSION}`;
  W = serviceWorld(['A', 'B']);
  const off = { chatInUse: () => false };
  const A = await W.boot('A', off); const B = await W.boot('B', off);
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 90_000);
  const dir = path.join(dirOf(A, kind), '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION}.jsonl`); const all = [...c.talk, ...after];
  fs.writeFileSync(file, Buffer.concat(all));
  await A.svc.chatFeedPoke();
  const row = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === chat);
  await W.until(async () => (await row(B))?.lines === all.length, 'B holds it all', 30_000);
  A.carrier.setOnline(false);
  // (said on A after it was cut off: B never saw it)
  fs.appendFileSync(file, Buffer.concat(unsent)); await A.svc.chatFeedPoke();
  await B.svc.takeOver(chat, { reason: 'host-offline' });
  const mine = path.join(dirOf(B, kind), '-synthetic-project', `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  const kept = fs.existsSync(mine) ? fs.readFileSync(mine) : Buffer.concat(c.talk);
  fs.writeFileSync(mine, Buffer.concat([kept, kind === 'claude-code' ? cc.user('said after the move', { sessionId: SESSION }) : native.user('said after the move')]));
  await B.svc.chatFeedPoke();
  A.carrier.setOnline(true);
  const host = B.svc.status().deviceId;
  await W.until(async () => (await row(A))?.hostDevice === host && (await row(B))?.state === 'ok', 'A learns B took over', 60_000);
  await W.quiet();
  return { versions: async () => Promise.all([A, B].map(async (d) => (await row(d))!.versions.length)) };
}

describe('a second version holds something a person would miss', () => {
  for (const kind of Object.keys(CASES) as Kind[]) {
    it(`${kind}: an old copy with only bookkeeping beyond the new one is not listed`, async () => {
      const w = await carriedOn(kind, CASES[kind].extra);
      expect(await w.versions()).toEqual([1, 1]);
    }, 120_000);
    it(`${kind}: an old copy with half a reply is listed`, async () => {
      const w = await carriedOn(kind, [...CASES[kind].extra, ...CASES[kind].half]);
      // (the person's own message crosses with the takeover; the unfinished reply does not)
      expect(await w.versions()).toEqual([2, 2]);
    }, 120_000);
    it(`${kind}: an old copy with a typed, unanswered message of its own is listed`, async () => {
      const w = await carriedOn(kind, CASES[kind].extra, CASES[kind].typed);
      expect(await w.versions()).toEqual([2, 2]);
    }, 120_000);
  }
});
