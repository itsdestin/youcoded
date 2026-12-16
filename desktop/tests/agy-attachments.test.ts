import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { promptBlocks } from '../src/main/agy/attachments';
import { findChannel } from '../src/main/ipc/channel-table';
import { IMAGE_LIMITS_DEFAULT } from '../src/main/harness/capability-profile';
import { MAX_ATTACHMENT_BYTES } from '../src/main/harness/image-support';
import { reportSendFailure } from '../src/renderer/state/native-send-copy';
import { recordedLines, replayAgy } from './helpers/agy-replay';

// Attachments in an Antigravity chat: what agy is sent, and when the message is held back instead.
vi.mock('../src/main/analytics-service', async (real) => ({ ...(await real<object>()), noteMilestone: vi.fn() }));
// The image block's shape is the one agy accepted in the recording img-all; a resource link was checked against the real agy 1.5.32.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-att-'));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const recordedImage = (recordedLines('img-all').find((l) => l.dir === 'out' && l.msg.method === 'session/prompt')!.msg.params as any).prompt[1];
const PNG = Buffer.from(recordedImage.data, 'base64');
const file = (name: string, bytes: Buffer | string = PNG): string => { const p = path.join(tmp, name); fs.writeFileSync(p, bytes); return p; };
const asIs = { prepare: vi.fn(async () => ({ kind: 'unchanged' as const })) };
/** A PNG header that claims a size (dimensions are read from the header; nothing decodes the rest). */
function pngOf(width: number, height: number, bytes = PNG.length): Buffer { const b = Buffer.alloc(bytes); PNG.copy(b); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); return b; }

describe('promptBlocks', () => {
  it('sends a picture exactly as agy accepted it, and any other file as a link', async () => {
    const note = file('my notes #1.txt', 'hello'); const svg = file('logo.svg', '<svg/>');
    expect(await promptBlocks([file('red.png'), note, svg], asIs)).toEqual({ ok: true, blocks: [
      { type: 'image', mimeType: recordedImage.mimeType, data: recordedImage.data },
      { type: 'resource_link', uri: pathToFileURL(note).href, name: 'my notes #1.txt' },
      { type: 'resource_link', uri: pathToFileURL(svg).href, name: 'logo.svg' },
    ] });
    expect(pathToFileURL(note).href).toContain('%20notes%20%231.txt');
  });

  it('uses the limits native Google chats use, and sends the shrunk copy when one was made', async () => {
    const small = file('small.jpg', PNG);
    const prepare = vi.fn(async () => ({ kind: 'prepared' as const, path: small, mediaType: 'image/jpeg' as const, width: 9000, height: 9000, preparedWidth: 64, preparedHeight: 64 }));
    const out = await promptBlocks([file('big.png', pngOf(9000, 9000))], { prepare });
    expect(prepare).toHaveBeenCalledWith(path.join(tmp, 'big.png'), IMAGE_LIMITS_DEFAULT);
    expect(out).toEqual({ ok: true, blocks: [{ type: 'image', mimeType: 'image/jpeg', data: PNG.toString('base64') }] });
  });

  it('holds the message back for a picture that is too large, naming it', async () => {
    const tooLarge = (name: string) => ({ ok: false, reason: 'picture-too-large', file: name });
    expect(await promptBlocks([file('heavy.png', pngOf(64, 64, MAX_ATTACHMENT_BYTES + 1))], asIs)).toEqual(tooLarge('heavy.png'));
    expect(await promptBlocks([file('wide.png', pngOf(9000, 9000))], undefined)).toEqual(tooLarge('wide.png')); // no shrinker on this computer
    const refused = { prepare: async () => ({ kind: 'refused' as const, reason: 'x', width: 20000, height: 20000 }) };
    expect(await promptBlocks([file('vast.png', pngOf(20000, 20000))], refused)).toEqual(tooLarge('vast.png'));
  });

  it('holds the message back for a picture that is missing or is not a picture, even when the shrinker breaks', async () => {
    const unreadable = (name: string) => ({ ok: false, reason: 'picture-unreadable', file: name });
    expect(await promptBlocks([path.join(tmp, 'gone.png')], asIs)).toEqual(unreadable('gone.png'));
    expect(await promptBlocks([file('fake.png', 'just text')], asIs)).toEqual(unreadable('fake.png'));
    expect(await promptBlocks([file('empty.png', '')], { prepare: async () => ({ kind: 'refused', reason: 'could not be prepared (EACCES)' }) })).toEqual(unreadable('empty.png'));
    expect((await promptBlocks([file('fine.png')], { prepare: async () => { throw new Error('boom'); } })).ok).toBe(true);
  });
});

describe('native:send for an Antigravity chat', () => {
  const runtime = (agySend: any, prepare: any = asIs.prepare) => ({ agy: { has: () => true, send: agySend }, nativeHost: {}, records: { noteSend: vi.fn() }, imagePreparer: { prepare } }) as any;
  const send = (rt: any, req: any) => findChannel('native:send')!.handler({ sessionId: 'a', ...req } as any, { door: 'desktop', sender: { id: 1 }, runtime: rt } as any) as Promise<any>;

  it('hands agy the same words as before plus the attachments, and a plain message exactly as before', async () => {
    const agy = vi.fn(async () => ({ status: 'delivered', steered: false }));
    const p = file('a.png'); const text = `${p} what is this?`;
    expect(await send(runtime(agy), { text, attachments: [p], sendId: 's1' })).toEqual({ status: 'sent' });
    expect(agy).toHaveBeenLastCalledWith('a', text, [{ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') }]);
    await send(runtime(agy), { text: 'hi' });
    expect(agy).toHaveBeenLastCalledWith('a', 'hi', []);
  });

  it('a bad picture sends nothing at all and says which one', async () => {
    const agy = vi.fn(); const rt = runtime(agy);
    expect(await send(rt, { text: 'x', attachments: [file('ok.png'), path.join(tmp, 'gone.png')], sendId: 's1' })).toEqual({ status: 'failed', reason: 'picture-unreadable', file: 'gone.png' });
    expect(agy).not.toHaveBeenCalled();
    expect(rt.records.noteSend).not.toHaveBeenCalled();
  });

  it('keeps the order typed: a plain message waits for the picture before it, but not for agy to answer that one', async () => {
    const order: string[] = []; let release!: () => void; let answer!: () => void;
    const gate = new Promise<void>((r) => { release = r; }); const answered = new Promise<void>((r) => { answer = r; });
    const agy = vi.fn(async (_s: string, text: string) => { order.push(text); if (text === 'picture') await answered; return { status: 'delivered', steered: false }; });
    const rt = runtime(agy, async () => { await gate; return { kind: 'unchanged' }; });
    const first = send(rt, { text: 'picture', attachments: [file('slow.png')] });
    const second = send(rt, { text: 'plain' });
    release();
    expect(await second).toEqual({ status: 'sent' }); // while the first still has no answer
    expect(order).toEqual(['picture', 'plain']);
    answer();
    expect(await first).toEqual({ status: 'sent' });
  });

  it('a picture chosen in a browser is on this computer before the message is sent: the upload answers with the path the send then uses', async () => {
    // WHY a moved temp folder: the real one is shared with the installed app.
    const moved = vi.spyOn(os, 'tmpdir').mockReturnValue(tmp);
    try {
      const stored = await findChannel('file:upload')!.handler({ name: 'phone.png', data: PNG.toString('base64'), size: PNG.length } as any, { door: 'remote' } as any) as { path: string };
      expect(stored.path.startsWith(tmp)).toBe(true);
      const agy = vi.fn(async () => ({ status: 'delivered', steered: false }));
      expect(await send(runtime(agy), { text: stored.path, attachments: [stored.path] })).toEqual({ status: 'sent' });
      expect((agy.mock.calls[0] as any[])[2][0].data).toBe(PNG.toString('base64'));
    } finally { moved.mockRestore(); }
  });
});

describe('through the real client and host', () => {
  it('the picture reaches agy after the words, and the chat line stays just the words', async () => {
    const red = file('red2.png');
    const run = await replayAgy('img-all', { send: async (host, prompt) => {
      const extra = prompt.length > 1 ? await promptBlocks([red], asIs) : { ok: true as const, blocks: [] };
      if (!extra.ok) throw new Error(extra.reason);
      return host.send((prompt[0] as { text: string }).text, extra.blocks);
    } });
    const recorded = recordedLines('img-all').filter((l) => l.dir === 'out' && l.msg.method === 'session/prompt').map((l) => (l.msg.params as any).prompt);
    expect(run.sent.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt)).toEqual(recorded);
    expect(run.events.filter((e) => e.type === 'user-message').map((e) => e.data)).toEqual(recorded.map((p: any) => ({ text: p[0].text })));
  });
});

describe('what the person is told', () => {
  it('names the picture and says the message is still there', () => {
    const said = (r: any): string => { let words = ''; reportSendFailure('a', r, (m) => { words = m; }); return words; };
    expect(said({ status: 'failed', reason: 'picture-too-large', file: 'a$&b.png' })).toBe("a$&b.png is too large to send. Your message wasn't sent. It's still in the box.");
    expect(said({ status: 'failed', reason: 'picture-unreadable', file: 'a.png' })).toBe("a.png couldn't be read. Your message wasn't sent. It's still in the box.");
    expect(said({ status: 'failed', reason: 'picture-unreadable' })).toBe("A picture couldn't be read. Your message wasn't sent. It's still in the box.");
  });
});
