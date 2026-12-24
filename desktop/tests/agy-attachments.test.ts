import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { promptBlocks } from '../src/main/agy/attachments';
import { findChannel } from '../src/main/ipc/channel-table';
import { IMAGE_LIMITS_DEFAULT } from '../src/main/harness/capability-profile';
import { downscaledNote, MAX_ATTACHMENT_BYTES } from '../src/main/harness/image-support';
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
    const small = file('small.png', PNG);
    const prepare = vi.fn(async () => ({ kind: 'prepared' as const, path: small, mediaType: 'image/png' as const, width: 9000, height: 9000, preparedWidth: 64, preparedHeight: 64 }));
    const out = await promptBlocks([file('big.png', pngOf(9000, 9000))], { prepare });
    expect(prepare).toHaveBeenCalledWith(path.join(tmp, 'big.png'), IMAGE_LIMITS_DEFAULT);
    expect(out).toEqual({ ok: true, blocks: [{ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') },
      { type: 'text', text: downscaledNote({ path: '/x/big.png', width: 9000, height: 9000 }, { width: 64, height: 64 }) }] }); // the words a native chat uses
  });

  it('labels a picture by what it is, not by its name', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 40, 0, 60, 3]), Buffer.alloc(20)]);
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([10, 0, 10, 0]), Buffer.alloc(20)]);
    const types = async (...files: string[]) => { const r = await promptBlocks(files, asIs); return r.ok && r.blocks.map((b: any) => b.mimeType); };
    expect(await types(file('really-jpeg.png', jpeg), file('really-gif.jpg', gif), file('really-png.webp'))).toEqual(['image/jpeg', 'image/gif', 'image/png']);
  });

  it('holds back pictures that are each fine but too much together, before reading them', async () => {
    const heavy = [1, 2, 3].map((n) => file(`heavy${n}.png`, pngOf(64, 64, 8 * 1024 * 1024)));
    const read = vi.spyOn(fs.promises, 'readFile');
    expect(await promptBlocks(heavy, asIs)).toEqual({ ok: false, reason: 'pictures-too-large', file: '' });
    expect(read).not.toHaveBeenCalled(); read.mockRestore();
    expect((await promptBlocks(heavy.slice(0, 2), asIs)).ok).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('never opens something that is not a file: a pipe or a device named like a picture', async () => {
    const pipe = path.join(tmp, 'pipe.png'); execFileSync('mkfifo', [pipe]);
    const device = path.join(tmp, 'zero.png'); fs.symlinkSync('/dev/zero', device);
    const prepare = vi.fn(async () => ({ kind: 'unchanged' as const }));
    for (const p of [pipe, device, tmp + '/folder.png']) {
      if (p.endsWith('folder.png')) fs.mkdirSync(p);
      expect(await promptBlocks([p], { prepare })).toEqual({ ok: false, reason: 'picture-unreadable', file: path.basename(p) });
    }
    expect(prepare).not.toHaveBeenCalled(); // the shrinker would open it too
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
    expect(agy).toHaveBeenLastCalledWith('a', text, [{ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') }], [p], 's1');   // and the paths, for the line the chat records
    await send(runtime(agy), { text: 'hi' });
    expect(agy).toHaveBeenLastCalledWith('a', 'hi', [], [], undefined);
  });

  it('a bad picture sends nothing at all and says which one', async () => {
    const agy = vi.fn(); const rt = runtime(agy);
    expect(await send(rt, { text: 'x', attachments: [file('ok.png'), path.join(tmp, 'gone.png')], sendId: 's1' })).toEqual({ status: 'failed', reason: 'picture-unreadable', file: 'gone.png' });
    expect(agy).not.toHaveBeenCalled();
    expect(rt.records.noteSend).not.toHaveBeenCalled();
  });

  it('a message agy itself turns down is not reported as a chat that stopped running', async () => {
    const refused = vi.fn(async () => ({ status: 'not-sent', reason: 'bad image', refused: true }));
    expect(await send(runtime(refused), { text: 'x' })).toEqual({ status: 'failed', reason: 'refused' });
    const waiting = vi.fn(async () => ({ status: 'not-sent', reason: 'a card waits', refused: true, cardWaiting: true }));
    expect(await send(runtime(waiting), { text: 'x' })).toEqual({ status: 'failed', reason: 'card-waiting' });
    expect(await send(runtime(vi.fn(async () => ({ status: 'not-sent', reason: 'gone' }))), { text: 'x' })).toEqual({ status: 'failed', reason: 'not-live' });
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
    expect(said({ status: 'failed', reason: 'pictures-too-large', file: '' })).toBe("These pictures are too large to send together. Your message wasn't sent. It's still in the box.");
    expect(said({ status: 'failed', reason: 'card-waiting' })).toBe('Antigravity is waiting for your answer on a card. Answer it first, then send your message.');
    expect(said({ status: 'failed', reason: 'refused' })).toBe("This chat couldn't take your message. Your message wasn't sent.");
    expect(said({ status: 'failed', reason: 'picture-unreadable' })).toBe("A picture couldn't be read. Your message wasn't sent. It's still in the box.");
  });
});
