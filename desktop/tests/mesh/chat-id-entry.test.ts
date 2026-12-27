// A chat id becomes a file name and a program argument. One from another device is checked where it comes in, and once more where a program is started.
import { describe, expect, it, vi } from 'vitest';
import { defaultProjectFolder, isChatLogKey } from '../../src/main/mesh/transcript-place';
import { introBodyOf, introsBodyOf, parseIntroBody, parseIntrosBody, type IntroBody } from '../../src/main/mesh/replicator/wire';
import { ChatMover, GROUP_MOVE } from '../../src/main/mesh/move-chat';
import { ensureRunning } from '../../src/main/mesh/move-follow';
import { NewChats } from '../../src/main/mesh/new-chat';
import { encode, decode } from '../../src/main/mesh/crypto/cbor';

const UUID = '7a1d0c52-1b2e-4c3d-9e8f-0a1b2c3d4e5f';
const GOOD = [`claude-code:${UUID}`, `native:${UUID}`, `antigravity:${UUID}`, 'claude-code:agent-1a2b3c4'];
const BAD = ['claude-code:--dangerously-skip-permissions', 'claude-code:-x', 'native:../../x', 'native:..', 'antigravity:a/b', 'antigravity:a\\b', 'claude-code:a b', 'claude-code:', UUID, 'shell:abc', `claude-code:${'a'.repeat(200)}`];
const via = <T>(v: T): unknown => decode(encode(v as never));
const intro = (chatId: string): IntroBody => ({ version: Buffer.alloc(32, 1), chatId, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, writer: Buffer.alloc(16, 2), nonce: Buffer.alloc(16, 3), sig: Buffer.alloc(64, 4) });

describe('an announcement from another device', () => {
  it('is taken for every kind of chat id in use', () => {
    for (const id of GOOD) expect(parseIntroBody(via(introBodyOf(intro(id)))).chatId).toBe(id);
  });
  it('is refused when its chat id is not one, and in a batch is left out by itself', () => {
    for (const id of BAD) {
      expect(() => parseIntroBody(via(introBodyOf(intro(id)))), id).toThrow();
      expect(parseIntrosBody(via(introsBodyOf([intro(GOOD[0]), intro(id)]))).map((i) => i.chatId), id).toEqual([GOOD[0]]);
    }
  });
});

describe('the chat log', () => {
  it('owns chat ids and nothing else', () => {
    for (const id of GOOD) expect(isChatLogKey(id), id).toBe(true);
    for (const id of [...BAD, 'rec:set:prefs']) expect(isChatLogKey(id), id).toBe(false);
  });
});

describe('a move asked by another device', () => {
  it('is refused like any bad message when its chat id is not one', async () => {
    const B = 'bb'.repeat(16); const A = 'aa'.repeat(16); const asked: string[] = [];
    const m = new ChatMover({
      self: B, port: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : (chat: string) => { asked.push(chat); return null; }) }) as never,
      nameOf: () => 'Laptop', isMember: () => true, link: { sendLive: () => true }, setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
    });
    for (const chat of BAD) {
      const body = via({ id: 'request0000000001', chat, role: 'take', check: false, to: B, num: '-', prov: '-', mdl: '-', talk: false, start: true });
      await expect(async () => m.onFrame({ group: GROUP_MOVE, header: { kind: 'move.ask', from: Buffer.from(A, 'hex') }, body } as never), chat).rejects.toThrow();
    }
    expect(asked).toEqual([]);
    m.stop();
  });
});

describe('the answer to a new chat asked of another device', () => {
  it('is not taken when the chat id it names is not one', async () => {
    const self = 'aa'.repeat(16); const other = 'bb'.repeat(16);
    for (const chat of ['claude-code:--x', 'claude-code:..', GOOD[0]]) {
      let n: NewChats;
      n = new NewChats({
        self, isMember: () => true, now: () => Date.now(), port: {} as never, store: { load: async () => [], save: async () => undefined }, setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
        link: { sendLive: ({ body }: { body: unknown }) => {
          const ask = body as { id: string; op: string };
          const answer = ask.op === 'number' ? { id: ask.id, ok: true, num: 'number0000000001' } : { id: ask.id, ok: true, data: JSON.stringify({ chat, version: 'ab'.repeat(32) }) };
          queueMicrotask(() => { void n.onFrame({ group: 'mesh.newchat', header: { kind: 'newchat.answer', from: Buffer.from(other, 'hex') }, body: via(answer) } as never); });
          return true;
        } },
      } as never);
      const r = await n.start(other, 'request0000000001', { kind: 'claude-code', project: null, model: 'sonnet', provider: null, preset: null, effort: 'high', fast: false, mode: 'plan' });
      expect(r, chat).toEqual(chat === GOOD[0] ? { ok: true, chatId: chat, version: 'ab'.repeat(32) } : { ok: false, reason: 'unknown-result' });
      n.stop();
    }
  });
});

describe('starting a program', () => {
  it('never hands it a session id that is not one', async () => {
    for (const bad of ['--dangerously-skip-permissions', '../x', '']) {
      const startSession = vi.fn(async () => true);
      const app = { hasSession: () => false, canStart: async () => null, startSession, endSession: async () => ({ windowId: null }), startFailure: () => undefined };
      const ok = await ensureRunning({ app: () => app as never, factsOf: async () => ({ cwd: '/p', runtime: 'claude-code', model: null, provider: null }), sessionIdOf: () => bad, stillMine: async () => true }, `claude-code:${bad}`);
      expect(ok, bad).toBe(false);
      expect(startSession, bad).not.toHaveBeenCalled();
    }
  });
});

describe('a project folder recorded by another device', () => {
  it('never names the folder above or the folder itself', () => {
    for (const cwd of ['..', '.']) for (const runtime of ['claude-code', 'native', 'antigravity'] as const) {
      expect(['.', '..'], `${runtime} ${cwd}`).not.toContain(defaultProjectFolder(runtime, cwd));
    }
  });
});
