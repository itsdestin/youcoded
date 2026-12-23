// @vitest-environment node
// Importing ChatGPT and Claude exports. The fixtures are made up from the two formats as documented by others;
// no real export has been read by these tests.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import { runImport, RECORD_NAME } from '../src/main/chat-import/run-import';
import { jsonArrayItems } from '../src/main/chat-import/json-array';
import { conversationEntries, listZip } from '../src/main/chat-import/zip-reader';
import { parseChat } from '../src/main/chat-import/parse-export';
import { chatMarkdown, fileName, tidy } from '../src/main/chat-import/markdown';
import { startImport, cancelImport, importProgress, importFolder, type ImportWorker } from '../src/main/chat-import/service';
import type { ImportJob } from '../src/main/chat-import/worker';

let tmp: string;
let folder: string;
beforeEach(async () => {
  tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chat-import-'));
  folder = path.join(tmp, 'Imported chats');
});
afterEach(async () => { await fs.promises.rm(tmp, { recursive: true, force: true }); });

const msg = (role: string, text: string, extra: object = {}) =>
  ({ author: { role }, content: { content_type: 'text', parts: [text] }, ...extra });

/** A ChatGPT chat whose first question was edited: two versions hang off the root. */
const gpt = (id: string, title = 'Trip to Porto') => ({
  conversation_id: id, title, create_time: 1_700_000_000.5, current_node: 'a2',
  mapping: {
    root: { id: 'root', message: null, parent: null, children: ['sys'] },
    sys: { id: 'sys', message: msg('system', 'secret system words'), parent: 'root', children: ['q1', 'q2'] },
    q1: { id: 'q1', message: msg('user', 'old wording of the question'), parent: 'sys', children: [] },
    q2: { id: 'q2', message: msg('user', 'What should I see in Porto? café ☕'), parent: 'sys', children: ['tool'] },
    tool: { id: 'tool', message: msg('assistant', 'search("porto")', { recipient: 'browser' }), parent: 'q2', children: ['a2'] },
    a2: { id: 'a2', message: msg('assistant', 'The Ribeira. ![map](https://track.example/p.png)'), parent: 'tool', children: [] },
  },
});

const claude = (uuid: string, name = 'Bread') => ({
  uuid, name, created_at: '2024-05-02T10:00:00Z',
  chat_messages: [
    { sender: 'human', text: 'Why is my loaf dense?', content: [{ type: 'text', text: 'Why is my loaf dense?' }],
      attachments: [{ file_name: '', extracted_content: 'flour 500g\n```\nwater 300g' }], files: [{ file_name: 'loaf.jpg' }] },
    { sender: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Under-proofed.' }] },
  ],
});

async function zipOf(files: Record<string, string>, name = 'export.zip'): Promise<string> {
  const zip = new JSZip();
  for (const [n, body] of Object.entries(files)) zip.file(n, body);
  const file = path.join(tmp, name);
  await fs.promises.writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return file;
}
const run = (filePath: string, dryRun = false, more: object = {}) => runImport({ filePath, folder, dryRun, ...more });
const read = (rel: string) => fs.promises.readFile(path.join(folder, rel), 'utf8');
const chatFiles = async (sub: string) => (await fs.promises.readdir(path.join(folder, sub))).sort();

describe('reading the two export shapes', () => {
  it('ChatGPT: only the version on screen, without system or tool messages, and remote pictures defused', async () => {
    const r = await run(await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]), 'chat.html': '<html>' }));
    expect(r).toMatchObject({ ok: true, imported: 1, counts: { source: 'chatgpt', found: 1, unreadable: 0 } });
    const body = await read('ChatGPT/2023-11-14 Trip to Porto.md');
    expect(body).toContain('## You\n\nWhat should I see in Porto? café ☕');
    expect(body).toContain('## ChatGPT\n\nThe Ribeira. !\\[map](https://track.example/p.png)');
    expect(body).not.toMatch(/old wording|secret system|search\(/);
    expect(body).toContain('Only the last version of edited messages');
    expect(await read('Index.md')).toContain('Trip to Porto (`ChatGPT/2023-11-14 Trip to Porto.md`)');
  });

  it('ChatGPT without current_node takes the newest ending', () => {
    const o: any = gpt('c1');
    delete o.current_node;
    o.mapping.a2.message.create_time = 50;
    expect(parseChat(o)!.messages.map((m) => m.fromYou)).toEqual([true, false]);
  });

  it('survives a parent loop and missing fields', () => {
    const loop = { mapping: { a: { parent: 'b', message: msg('user', 'hi') }, b: { parent: 'a' } }, current_node: 'a' };
    const chat = parseChat(loop)!;
    expect(chat.messages).toEqual([{ fromYou: true, text: 'hi' }]);
    expect(chat.id).toHaveLength(24);
    expect(fileName(chat)).toBe('undated hi');
  });

  it('Claude: text, a pasted attachment (fenced safely) and a file name; no thinking', async () => {
    const r = await run(await zipOf({ 'data-2024/conversations.json': JSON.stringify([claude('u1')]), 'data-2024/users.json': '[]' }));
    expect(r).toMatchObject({ ok: true, imported: 1, counts: { source: 'claude' } });
    const body = await read('Claude/2024-05-02 Bread.md');
    expect(body).toContain('Attached: pasted text\n\n````\nflour 500g\n```\nwater 300g\n````');
    expect(body).toContain('Attached: loaf.jpg');
    expect(body).toContain('## Claude\n\nUnder-proofed.');
    expect(body).not.toContain('hmm');
  });

  it('counts broken and empty chats and still imports the rest', async () => {
    const items = [JSON.stringify(gpt('c1')), '{"title": nonsense}', '{"something":"else"}', JSON.stringify({ uuid: 'e', chat_messages: [] })];
    const r = await run(await zipOf({ 'conversations.json': `[${items.join(',')}]` }));
    expect(r).toMatchObject({ ok: true, imported: 1, counts: { found: 1, unreadable: 2, empty: 1 } });
  });

  it('reads an export split into numbered parts, and a bare conversations.json', async () => {
    const zip = await zipOf({ 'conversations-000.json': JSON.stringify([gpt('c1')]), 'conversations-001.json': JSON.stringify([gpt('c2', 'Second')]) });
    expect(await run(zip, true)).toMatchObject({ ok: true, counts: { found: 2 } });
    const bare = path.join(tmp, 'conversations.json');
    await fs.promises.writeFile(bare, `\ufeff${JSON.stringify([claude('u1')])}`);
    expect(await run(bare, true)).toMatchObject({ ok: true, counts: { found: 1, source: 'claude' } });
  });
});

describe('running again', () => {
  it('a dry run writes nothing', async () => {
    expect(await run(await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) }), true)).toMatchObject({ ok: true, imported: 0 });
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('skips what is already there and adds only what is new, even a deleted one stays deleted', async () => {
    await run(await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) }));
    await fs.promises.rm(path.join(folder, 'ChatGPT/2023-11-14 Trip to Porto.md'));
    const again = await zipOf({ 'conversations.json': JSON.stringify([gpt('c1'), gpt('c2')]) }, 'again.zip');
    expect(await run(again, true)).toMatchObject({ counts: { found: 2, already: 1 } });
    expect(await run(again)).toMatchObject({ imported: 1, counts: { already: 1 } });
    expect(await chatFiles('ChatGPT')).toEqual(['2023-11-14 Trip to Porto.md']);
  });

  it('two chats with one title get two files; a lost record does not make copies', async () => {
    const zip = await zipOf({ 'conversations.json': JSON.stringify([gpt('c1'), gpt('c2')]) });
    await run(zip);
    expect(await chatFiles('ChatGPT')).toEqual(['2023-11-14 Trip to Porto (2).md', '2023-11-14 Trip to Porto.md']);
    await fs.promises.rm(path.join(folder, RECORD_NAME));
    expect(await run(zip)).toMatchObject({ imported: 0, counts: { already: 2 } });
    expect(await chatFiles('ChatGPT')).toHaveLength(2);
  });

  it('never overwrites a file that is not its own, including an Index.md the person wrote', async () => {
    await fs.promises.mkdir(path.join(folder, 'ChatGPT'), { recursive: true });
    await fs.promises.writeFile(path.join(folder, 'ChatGPT/2023-11-14 Trip to Porto.md'), 'mine');
    await fs.promises.writeFile(path.join(folder, 'Index.md'), 'my index');
    await run(await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) }));
    expect(await read('ChatGPT/2023-11-14 Trip to Porto.md')).toBe('mine');
    expect(await read('Index.md')).toBe('my index');
    expect(await read('Imported chats index.md')).toContain('Trip to Porto');
  });
});

describe('safety', () => {
  it('a title cannot steer the file outside its folder', async () => {
    for (const title of ['../../../etc/passwd', '..\\..\\x', 'a/b:c*?', '...', 'CON', '🎉'.repeat(200)]) {
      const name = fileName(parseChat(gpt('c', title))!);
      expect(name).not.toMatch(/[/\\:*?]/);
      expect(Buffer.byteLength(name)).toBeLessThan(200);
      expect(name.startsWith('2023-11-14 ')).toBe(true);
    }
  });

  it('ignores entries whose names climb out of the archive', () => {
    const e = (name: string) => ({ name, method: 8, encrypted: false, compressedSize: 1, size: 1, headerOffset: 0 });
    expect(conversationEntries(['../conversations.json', '/conversations.json', 'C:/conversations.json', 'a/b/conversations.json', 'ok/conversations.json'].map(e)).map((x) => x.name))
      .toEqual(['ok/conversations.json']);
  });

  it('wrong, unknown, damaged and lying files are refused in kind, writing nothing', async () => {
    const text = path.join(tmp, 'notes.zip');
    await fs.promises.writeFile(text, 'just some words, not a zip at all');
    expect(await run(text)).toMatchObject({ ok: false, error: 'not-export' });
    expect(await run(await zipOf({ 'photo.txt': 'x' }, 'other.zip'))).toMatchObject({ ok: false, error: 'not-export' });
    expect(await run(await zipOf({ 'conversations.json': '{"a":1}' }, 'obj.zip'))).toMatchObject({ ok: false, error: 'not-export' });
    expect(await run(await zipOf({ 'conversations.json': '[{"id":1}]' }, 'unknown.zip'))).toMatchObject({ ok: false, error: 'not-export' });

    const good = await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) });
    const bytes = await fs.promises.readFile(good);
    const cut = path.join(tmp, 'cut.zip');
    await fs.promises.writeFile(cut, bytes.subarray(0, bytes.length - 40));
    expect(await run(cut)).toMatchObject({ ok: false, error: 'damaged' });
    expect(await run(await zipOf({ 'conversations.json': '[{"mapping":{' }, 'half.zip'))).toMatchObject({ ok: false, error: 'damaged' });

    // Declares 10 bytes, unpacks to far more.
    const lying = Buffer.from(bytes);
    lying.writeUInt32LE(10, lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
    const bomb = path.join(tmp, 'bomb.zip');
    await fs.promises.writeFile(bomb, lying);
    expect(await run(bomb)).toMatchObject({ ok: false, error: 'damaged' });

    const locked = Buffer.from(bytes);
    locked.writeUInt16LE(1, locked.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8);
    const enc = path.join(tmp, 'enc.zip');
    await fs.promises.writeFile(enc, locked);
    expect(await run(enc)).toMatchObject({ ok: false, error: 'encrypted' });
    expect(await run(path.join(tmp, 'gone.zip'))).toMatchObject({ ok: false, error: 'failed' });
    expect(await fs.promises.readdir(folder).catch(() => [])).toEqual([]);
  });

  it('reads a ZIP64 table of contents', async () => {
    const bytes = await fs.promises.readFile(await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) }));
    const end = bytes.length - 22;
    const big = Buffer.alloc(56);
    big.writeUInt32LE(0x06064b50, 0);
    big.writeBigUInt64LE(BigInt(bytes.readUInt16LE(end + 10)), 32);
    big.writeBigUInt64LE(BigInt(bytes.readUInt32LE(end + 12)), 40);
    big.writeBigUInt64LE(BigInt(bytes.readUInt32LE(end + 16)), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(end), 8);
    const eocd = Buffer.from(bytes.subarray(end));
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 16);
    const file = path.join(tmp, 'z64.zip');
    await fs.promises.writeFile(file, Buffer.concat([bytes.subarray(0, end), big, locator, eocd]));
    expect((await listZip(file)).map((e) => e.name)).toEqual(['conversations.json']);
    expect(await run(file, true)).toMatchObject({ ok: true, counts: { found: 1 } });
  });
});

describe('large files', () => {
  it('splits correctly whatever the chunk boundaries', async () => {
    const value = [{ a: 'quote " brace } bracket ] \\ slash', n: [1, { m: '€🎉' }] }, {}, { b: '\\"' }];
    const bytes = Buffer.from(` ${JSON.stringify(value, null, 1)} \n`);
    for (const size of [1, 2, 3, 7, 1000]) {
      const chunks = async function* () { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); };
      const got: unknown[] = [];
      for await (const item of jsonArrayItems(chunks())) got.push(item);
      expect(got).toEqual(value);
    }
  });

  it('an oversized chat is counted, not buffered, and the next one still reads', async () => {
    const big = { ...claude('big'), chat_messages: [{ sender: 'human', text: 'x'.repeat(100_000) }] };
    const zip = await zipOf({ 'conversations.json': JSON.stringify([big, claude('u1')]) });
    expect(await run(zip, true, { maxItemBytes: 50_000 })).toMatchObject({ counts: { found: 1, unreadable: 1 } });
  });

  it('a 60 MB export imports with progress, and Cancel keeps what it had and finishes on the next run', async () => {
    const filler = 'lorem ipsum '.repeat(1700); // ~20 KB a chat
    const many = Array.from({ length: 3000 }, (_, i) => ({ uuid: `u${i}`, name: `Chat ${i}`, chat_messages: [{ sender: 'human', text: filler }] }));
    const json = JSON.stringify(many);
    expect(json.length).toBeGreaterThan(60_000_000);
    const zip = await zipOf({ 'conversations.json': json });
    let calls = 0;
    const percents: number[] = [];
    const stopped = await run(zip, false, { cancelled: () => ++calls > 250, onProgress: (p: { percent: number }) => percents.push(p.percent) });
    expect(stopped).toMatchObject({ ok: true, cancelled: true, imported: 250 });
    expect(percents.length).toBeGreaterThan(0);
    expect(percents.every((p) => p >= 0 && p < 100)).toBe(true);
    expect(await run(zip)).toMatchObject({ ok: true, imported: 2750, counts: { found: 3000, already: 250 } });
    expect(await chatFiles('Claude')).toHaveLength(3000);
  }, 60_000);
});

describe('the one-at-a-time job', () => {
  /** A worker in this process: same messages as worker.ts. */
  const fake = (spawned: ImportJob[]) => (job: ImportJob): ImportWorker => {
    spawned.push(job);
    const listeners: Record<string, (v: any) => void> = {};
    let cancelled = false;
    setTimeout(() => void runImport({ ...job, cancelled: () => cancelled, onProgress: (progress) => listeners.message({ progress }) })
      .then((result) => listeners.message({ result })), 0);
    return { on: (event, fn) => { listeners[event] = fn; }, postMessage: (m) => { if (m === 'cancel') cancelled = true; } };
  };

  it('lists the folder after a real import, not after a count, a failure or a cancel before anything', async () => {
    const zip = await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) });
    const listed: string[] = [];
    const options = { folder, spawn: fake([]), register: (f: string) => { listed.push(f); } };
    await startImport(zip, true, options);
    await startImport(path.join(tmp, 'gone.zip'), false, options);
    const cancelled = startImport(zip, false, options);
    cancelImport();
    expect(await cancelled).toMatchObject({ cancelled: true, imported: 0 });
    expect(listed).toEqual([]);
    await startImport(zip, false, options);
    expect(listed).toEqual([folder]);
    expect(importProgress()).toBeNull();
  });

  it('lists the folder when a later part is damaged after chats were written', async () => {
    const zip = await zipOf({ 'conversations-1.json': JSON.stringify([gpt('c1')]), 'conversations-2.json': '[{"a":' });
    const listed: string[] = [];
    const options = { folder, spawn: fake([]), register: (f: string) => { listed.push(f); } };
    expect(await startImport(zip, false, options)).toMatchObject({ ok: false, error: 'damaged', imported: 1 });
    expect(listed).toEqual([folder]);
  });

  it('a second request stops the first before it starts', async () => {
    const zip = await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) });
    const spawned: ImportJob[] = [];
    const options = { folder, spawn: fake(spawned), register: () => {} };
    const first = startImport(zip, false, options);
    const second = startImport(zip, true, options);
    expect(await first).toMatchObject({ cancelled: true });
    expect(await second).toMatchObject({ ok: true, cancelled: false });
    expect(spawned).toHaveLength(2);
  });

  it('a worker that dies answers instead of hanging', async () => {
    const dead = (): ImportWorker => {
      const listeners: Record<string, (v: any) => void> = {};
      setTimeout(() => listeners.exit(1), 0);
      return { on: (event, fn) => { listeners[event] = fn; }, postMessage: () => {} };
    };
    expect(await startImport('x.zip', true, { folder, spawn: dead })).toMatchObject({ ok: false, error: 'failed' });
  });
});

describe('markdown', () => {
  it('closes a code block the message left open, and leaves code alone', () => {
    expect(tidy('```js\n![x](y)')).toBe('```js\n![x](y)\n```');
    expect(chatMarkdown(parseChat(claude('u1'))!)).toContain('# Bread');
  });
});

describe('where the chats go', () => {
  it('a half-written file is removed, so the next run writes it whole instead of calling it done', async () => {
    const zip = await zipOf({ 'conversations.json': JSON.stringify([gpt('c1')]) });
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file: any, flags?: any, mode?: any) => {
      const handle = await open(file, flags, mode);
      if (flags === 'wx' && String(file).endsWith('.md')) {
        handle.writeFile = async () => {
          await handle.write('<!-- half');
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        };
      }
      return handle;
    });
    expect(await run(zip)).toMatchObject({ ok: false, error: 'disk' });
    spy.mockRestore();
    expect(await chatFiles('ChatGPT')).toEqual([]);
    expect(await run(zip)).toMatchObject({ ok: true, imported: 1 });
  });

  it('once the folder has been moved into synced projects, later imports go there', async () => {
    const roots = { youcodedRoot: tmp, projectsRoot: path.join(tmp, 'Projects') };
    expect(await importFolder(roots)).toBe(path.join(tmp, 'Imported chats'));
    const synced = path.join(roots.projectsRoot, 'Imported chats');
    await fs.promises.mkdir(synced, { recursive: true });
    expect(await importFolder(roots)).toBe(path.join(tmp, 'Imported chats')); // someone else's folder of that name
    await fs.promises.writeFile(path.join(synced, RECORD_NAME), '{}');
    expect(await importFolder(roots)).toBe(synced);
  });
});
