// Talk-only start of an assistant ("native") chat (Mesh, design 5.4): the chat's project is on another device. The session keeps the whole conversation, attaches NO tool (not even after a model swap),
// reads nothing from the missing folder, carries the note in its instructions only, and writes new lines into the chat's own file under the project's storage name.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { nativeStoreSlug } from '../src/main/slug-encoding';

const CHUNKS = ([
  { type: 'stream-start', warnings: [] }, { type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: 'Hi there' }, { type: 'text-end', id: 'p1' },
  { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } } },
] as unknown) as LanguageModelV4StreamPart[];
const calls: Array<{ tools: unknown; prompt: unknown }> = [];
const factory = async () => new MockLanguageModelV4({ doStream: async (o: any) => { calls.push({ tools: o.tools, prompt: o.prompt }); return { stream: simulateReadableStream({ chunks: CHUNKS }) }; } }) as any;
const NO_CONTEXT = async () => ({ contextLength: null, totalSlots: null });
const GONE = path.join(os.tmpdir(), 'native-talk-gone-project-' + process.pid);   // a project folder that exists on no device here

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-talk-')); calls.length = 0; });
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

function turnDone(h: NativeSessionHost): Promise<void> { return new Promise((res) => { const on = (e: any) => { if (e.type === 'turn-complete') { h.off('transcript-event', on); res(); } }; h.on('transcript-event', on); }); }

describe('a talk-only assistant chat', () => {
  it('resumes from the chat\'s own file although its project folder is not here, has no tools, tells the model where the files are, and appends to the same file', async () => {
    // an ordinary chat with a tool-capable model, then its file is filed under the (missing) project's storage name, as the Mesh places it
    const first = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null);
    await first.create({ sessionId: 's-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    const t1 = turnDone(first); first.send('s-1', 'first question'); await t1; await first.drain('s-1'); await first.destroyAll();
    expect(((calls[0].tools ?? []) as unknown[]).length).toBeGreaterThan(0);   // proof the check below can tell: the ordinary chat WAS offered tools
    const home = new NativeHome(root);
    const from = home.sessionFilePath(nativeStoreSlug(root), 's-1'); const to = home.sessionFilePath(nativeStoreSlug(GONE), 's-1');
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); const before = fs.readFileSync(to, 'utf8');
    expect(fs.existsSync(GONE)).toBe(false);

    const host = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null);
    expect(await host.resume('s-1', GONE, undefined, { talkOnly: true, note: 'NOTE: the files are elsewhere' })).toBe(true);
    expect((await host.getHistoryAsync('s-1'))!.length).toBe(3);                    // the whole conversation is there
    const session = (host as any).live.get('s-1').session;
    expect(session.profileSnapshot.supportsTools).toBe(false);          // no tool attached
    expect(session.opts.systemPrompt).toContain('NOTE: the files are elsewhere');
    expect(session.buildAiTools()).toEqual({});

    // a model swap re-resolves the profile; the talk-only session must stay without tools
    session.setBinding({ providerId: 'openrouter', modelId: 'other' }, null, { ...session.profileSnapshot, supportsTools: true });
    expect(session.profileSnapshot.supportsTools).toBe(false);
    expect(session.buildAiTools()).toEqual({});

    const t2 = turnDone(host); host.send('s-1', 'second question'); await t2; await host.drain('s-1');
    expect(calls.at(-1)!.tools ?? []).toEqual([]);                      // the model is offered no tool at all
    await host.destroyAll();
    const after = fs.readFileSync(to, 'utf8');
    expect(after.startsWith(before)).toBe(true);                        // nothing earlier was edited
    expect(after.length).toBeGreaterThan(before.length);                // the new lines went to the same file
    expect(fs.readdirSync(path.dirname(to))).toEqual(['s-1.jsonl']);     // and there is no second file
    expect(fs.existsSync(GONE)).toBe(false);                            // the missing folder was never created
  });
  it('a resume with only the "files are back" note keeps its tools and carries the note', async () => {
    const first = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null);
    await first.create({ sessionId: 's-2', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    await first.destroyAll();
    const host = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null);
    expect(await host.resume('s-2', root, undefined, { talkOnly: false, note: 'NOTE: back' })).toBe(true);
    const session = (host as any).live.get('s-2').session;
    expect(session.profileSnapshot.supportsTools).toBe(true);
    expect(session.opts.systemPrompt).toContain('NOTE: back');
    await host.destroyAll();
  });
  it('starts none of the person\'s tool servers for a talk-only chat, and still starts them for an ordinary resume', async () => {
    const first = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null);
    await first.create({ sessionId: 's-3', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    await first.destroyAll();
    const acquire = vi.fn(async () => ({ servers: [], unavailableServers: [], release: async () => undefined }));
    const mk = () => { const h = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null); (h as any).mcpManager = { destroyAll: async () => undefined, acquire }; return h; };   // WHY assigned: the pool is a late constructor argument
    const talk = mk();
    expect(await talk.resume('s-3', root, undefined, { talkOnly: true })).toBe(true);
    await talk.destroyAll();
    expect(acquire).not.toHaveBeenCalled();
    const plain = mk();
    expect(await plain.resume('s-3', root)).toBe(true);
    await plain.destroyAll();
    expect(acquire).toHaveBeenCalled();   // proof the counter can tell: the ordinary resume does connect them
  });
});
