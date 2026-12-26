// The assistant's file tools (Read, Write, Edit, Glob, Grep) and the guards around them, run for real against
// a temp folder. Text these tools return goes to the model, so its key idea is checked with loose patterns.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as childProcess from 'child_process';

// Spy on spawn (real one kept) so we can see what ripgrep was launched with.
const spawnSpy = vi.fn();
vi.mock('child_process', async (importActual) => {
  const actual = await importActual<typeof import('child_process')>();
  return { ...actual, spawn: (...args: any[]) => { spawnSpy(...args); return (actual.spawn as any)(...args); } };
});
import { ReadTool, readSizeError, MAX_READ_BYTES } from '../src/main/harness/tools/read';
import { WriteTool } from '../src/main/harness/tools/write';
import { EditTool, MAX_FOLD_CHARS } from '../src/main/harness/tools/edit';
import { GlobTool } from '../src/main/harness/tools/glob';
import { GrepTool, resolveRgPath } from '../src/main/harness/tools/grep';
import { shellCwdMissHint, workspaceRootMissHint } from '../src/main/harness/tools/guards';
import { SEARCH_TIMEOUT_MS } from '../src/main/harness/tools/registry';
import type { ToolContext, ToolResultPayload } from '../src/main/harness/tools/types';
import { pngHeader } from './helpers/image-fixtures';
import { IMAGE_LIMITS_OPENAI } from '../src/main/harness/capability-profile';
import { toolSandbox, makeCtx } from './helpers/tool-rig';

const box = toolSandbox();
const shapeOf = (schema: unknown) => (schema as { shape: Record<string, { description?: string }> }).shape;
const put = (name: string, content: string | Buffer) => {
  const p = path.join(box.dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};
const read = (file: string, extra: object = {}, c: ToolContext = box.ctx) => ReadTool.execute({ file_path: file, ...extra }, c);
const edit = (file: string, old_string: string, new_string: string, extra: object = {}) =>
  EditTool.execute({ file_path: file, old_string, new_string, ...extra }, box.ctx);
const onDisk = (name: string) => fs.readFileSync(path.join(box.dir, name), 'utf8');
const rgArgsFor = (pattern: string): string[] => {
  const call = spawnSpy.mock.calls.find((c) => Array.isArray(c[1]) && c[1].includes(pattern));
  expect(call, 'expected a spawn call running ripgrep').toBeTruthy();
  return call![1] as string[];
};

describe('Read', () => {
  it('shows numbered lines, pages with an honest pointer to the rest, and refuses binary, huge or out-of-range reads', async () => {
    put('a.txt', 'alpha\nbravo\ncharlie\n');
    const r = await read('a.txt');
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('     1\talpha');
    expect(r.text).toContain('     3\tcharlie');
    // The edit gate depends on Read recording the file (win32 lower-cases the key).
    const key = path.resolve(box.dir, 'a.txt');
    expect(box.ctx.readRegistry.has(process.platform === 'win32' ? key.replace(/\\/g, '/').toLowerCase() : key)).toBe(true);
    expect(r.text).not.toContain('[showing'); // whole file fits: no bounds claimed

    put('big.txt', Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join('\n'));
    const page = await read('big.txt', { offset: 1, limit: 20 });
    expect(page.text).toContain('line20');
    expect(page.text).not.toContain('line21');
    expect(page.text).toMatch(/20 of 100 lines.*offset=21/);

    // A trailing newline must not count as a phantom extra line.
    const three = await read('a.txt', { offset: 1, limit: 2 });
    expect(three.text).toMatch(/of 3 lines/);

    const past = await read('a.txt', { offset: 99 });
    expect(past.isError).toBe(true);
    expect(past.text).toMatch(/offset 99.*past the end.*3 lines/);
    expect(past.text).toMatch(/^Read failed/); // a bad request ...

    put('bin', Buffer.from([0x41, 0x00, 0x42]));
    const bin = await read('bin');
    expect(bin.isError).toBe(true);
    expect(bin.text).toMatch(/^Read rejected.*binary/); // ... versus a file refused outright

    expect(readSizeError(MAX_READ_BYTES, 'edge.log')).toBeNull();
    const big = readSizeError(MAX_READ_BYTES + 1, 'huge.log');
    expect(big).toMatch(/^Read rejected.*huge\.log.*50 MB/);
    expect(big).toMatch(/Grep|head\/tail/); // tells the model what to do instead
  });

  it('hands pictures to vision models (downscaled ones honestly), and refuses them clearly otherwise', async () => {
    const png = put('shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const vision = { ...makeCtx(box.dir), supportsVision: true };
    const ok = await read(png, {}, vision);
    expect(ok.isError).toBeFalsy();
    expect(ok.images).toEqual([png]);
    expect(ok.text).toMatch(/image\/png/);

    // No vision, unsupported format, oversize: each refuses and never also promises the image.
    const noVision = await read(png, {}, { ...makeCtx(box.dir), supportsVision: false });
    const svg = await read(put('vector.svg', '<svg/>'), {}, vision);
    const huge = await read(put('huge.png', Buffer.alloc(11 * 1024 * 1024)), {}, vision);
    for (const r of [noVision, svg, huge]) { expect(r.isError).toBe(true); expect(r.images).toBeUndefined(); }
    expect(noVision.text).toMatch(/cannot view images/);
    expect(svg.text).toMatch(/cannot be delivered/i);
    expect(huge.text).toMatch(/11\.5 MB.*10\.5 MB/s); // the real size and the real limit

    // An over-limit picture is promised as the PREPARED copy, with the downscale disclosed.
    const big = put('contact.png', pngHeader(2904, 17528));
    const small = put('cache/abc-contact.png', pngHeader(1221, 7372));
    const prepare = vi.fn(async () => ({ kind: 'prepared' as const, path: small, mediaType: 'image/png' as const, width: 2904, height: 17528, preparedWidth: 1221, preparedHeight: 7372 }));
    const services = { images: { prepare, preparedPathFor: () => null } };
    const down = await read(big, {}, { ...vision, imageLimits: IMAGE_LIMITS_OPENAI, services });
    expect(prepare).toHaveBeenCalledWith(big, IMAGE_LIMITS_OPENAI);
    expect(down.images).toEqual([small]);
    expect(down.imageLabels).toEqual(['contact.png']);
    expect(down.text).toMatch(/2904.17528.*downscaled.*1221.7372/);

    // In budget: promised as-is. Refused by the preparer: an error that promises nothing. Non-vision: preparer never asked.
    const fine = vi.fn(async () => ({ kind: 'unchanged' as const, width: 640, height: 480 }));
    const same = await read(put('ok.png', pngHeader(640, 480)), {}, { ...vision, services: { images: { prepare: fine, preparedPathFor: () => null } } });
    expect(fine).toHaveBeenCalledTimes(1);
    expect(same.images).toEqual([path.join(box.dir, 'ok.png')]);
    const reason = 'is too large to downscale. Crop it with Bash and Read the copy.';
    const refuse = vi.fn(async () => ({ kind: 'refused' as const, reason, width: 20000, height: 20000 }));
    const refused = await read(put('vast.png', pngHeader(20000, 20000)), {}, { ...vision, services: { images: { prepare: refuse, preparedPathFor: () => null } } });
    expect(refused.isError).toBe(true);
    expect(refused.images).toBeUndefined();
    expect(refused.text).toContain(reason);
    const never = vi.fn(async () => ({ kind: 'unchanged' as const }));
    await read(big, {}, { ...makeCtx(box.dir), supportsVision: false, services: { images: { prepare: never, preparedPathFor: () => null } } });
    expect(never).not.toHaveBeenCalled();
    expect((await read(big, {}, vision)).images).toEqual([big]); // no preparer wired: the driver's gate decides

    // Only vision models are told Read can show pictures.
    expect(ReadTool.descriptionFor!({ supportsVision: true })).toMatch(/actual picture.*screenshot|screenshot.*actual picture/s);
    expect(ReadTool.descriptionFor!({ supportsVision: false })).toBeUndefined();
    expect(ReadTool.shortDescriptionFor!({ supportsVision: true })).toMatch(/actual picture/);
    expect(ReadTool.shortDescriptionFor!({ supportsVision: false })).toBeUndefined();
  });
});

describe('Read: a local model that cannot see pictures', () => {
  const ask = (extra: object) => {
    const p = put('shot.png', Buffer.from([1]));
    return read(p, {}, { ...makeCtx(box.dir), supportsVision: false, localEngine: true, ...extra } as ToolContext);
  };
  it('is told vision is not set up, and where to look', async () => {
    const r = await ask({});
    expect(r.text).toContain('vision is not set up');
    expect(r.text).toContain('Assistant settings → Local models');
  });
  it.each([
    [{ state: 'available' as const, bytes: 931_000_000 }, '"Add vision (0.9 GB)"'],
    [{ state: 'ready' as const, bytes: 1 }, 'without vision'],
    [{ state: 'none' as const, bytes: null }, 'no vision file'],
  ])('with vision %o says what can be done about it', async (vision, key) => {
    const r = await ask({ localVision: async () => vision });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(key);
  });
});

describe('Write and Edit, and the read-before-change gate', () => {
  it('refuses to change a file the model has not read, and says how to satisfy the gate', async () => {
    put('a.txt', 'hello\n');
    const e = await edit('a.txt', 'hello', 'bye');
    const w = await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, box.ctx);
    expect(e.isError).toBe(true);
    expect(w.isError).toBe(true);
    expect(e.text).toMatch(/read .* first/i);
    expect(w.text).toMatch(/Read it first/i);
    // The in-band explanation: both tools satisfy the gate, a shell view does not, and why.
    expect(e.text).toMatch(/Read or Written/);
    expect(e.text).toMatch(/cat.*grep|grep.*cat/);
    expect(e.text).toMatch(/records the file.s contents/);
    for (const d of [EditTool.description, WriteTool.description]) {
      expect(d).toMatch(/Read or Written/);
      expect(d).toMatch(/record the file.s contents/);
    }
    expect(onDisk('a.txt')).toBe('hello\n');
  });

  it('compares contents, not timestamps: an outside change with the same mtime is caught, a bare touch is not', async () => {
    for (const change of ['edit', 'write'] as const) {
      const p = put('a.txt', 'hello\n');
      box.ctx.readRegistry.clear();
      await read('a.txt');
      const { atime, mtime } = fs.statSync(p);
      fs.writeFileSync(p, 'hello world\n');
      fs.utimesSync(p, atime, mtime); // an mtime check would wave this through
      const r = change === 'edit' ? await edit('a.txt', 'hello', 'bye') : await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, box.ctx);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/changed on disk since you last Read or Wrote it/i);
      expect(r.text).toMatch(/contents no longer match/i);
      expect(onDisk('a.txt')).toBe('hello world\n'); // the rejected change touched nothing
    }
    // Same bytes, newer mtime (a touch or checkout): still allowed.
    for (const change of ['edit', 'write'] as const) {
      const p = put('b.txt', 'hello\n');
      box.ctx.readRegistry.clear();
      await read('b.txt');
      const later = new Date(Date.now() + 2000);
      fs.utimesSync(p, later, later);
      const r = change === 'edit' ? await edit('b.txt', 'hello', 'bye') : await WriteTool.execute({ file_path: 'b.txt', content: 'bye\n' }, box.ctx);
      expect(r.isError).toBeFalsy();
      expect(onDisk('b.txt')).toBe('bye\n');
    }
  });

  it('refuses to edit a file that is not UTF-8 text and leaves its bytes untouched', async () => {
    const bytes = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from('\nhello\n')]);
    const p = put('latin1.txt', bytes);
    await read('latin1.txt');
    const r = await edit('latin1.txt', 'hello', 'bye');
    expect(r.isError).toBe(true);
    expect(fs.readFileSync(p).equals(bytes)).toBe(true);
  });

  it('Write creates new files and folders without a prior read, and what it writes counts as read for the next Edit', async () => {
    const r = await WriteTool.execute({ file_path: 'deep/nested/x.txt', content: 'line1\nline2\n' }, box.ctx);
    expect(r.isError).toBeFalsy();
    expect(onDisk('deep/nested/x.txt')).toBe('line1\nline2\n');
    expect(r.structuredPatch!.length).toBeGreaterThan(0);
    expect(r.text).toMatch(/counts as having Read it/);
    const e = await edit('deep/nested/x.txt', 'line1', 'v2');
    expect(e.isError).toBeFalsy();
    expect(onDisk('deep/nested/x.txt')).toBe('v2\nline2\n');
    // A fresh read followed by an overwrite is fine.
    put('a.txt', 'old\n');
    await read('a.txt');
    expect((await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, box.ctx)).isError).toBeFalsy();
    expect(onDisk('a.txt')).toBe('new\n');
  });

  it('a single stray CRLF does not rewrite every line: the majority ending wins', async () => {
    const { preserveFormat } = await import('../src/main/harness/tools/edit');
    expect(preserveFormat('#!/bin/sh\r\necho one\necho two\n', '#!/bin/sh\necho 1\necho two\n')).toBe('#!/bin/sh\necho 1\necho two\n');
    expect(preserveFormat('a\r\nb\r\nc\n', 'a\nB\nc\n')).toBe('a\r\nB\r\nc\r\n');
  });

  it('Edit replaces exactly what was asked: counts duplicates, honours replace_all, treats $ literally, reports no-ops', async () => {
    const p = put('a.txt', 'x\nx\nx\n');
    await read('a.txt');
    const dup = await edit('a.txt', 'x', 'y');
    expect(dup.isError).toBe(true);
    expect(dup.text).toContain('matches 3 times');
    expect(EditTool.inputSchema.safeParse({ file_path: 'a.txt', old_string: '', new_string: 'X', replace_all: true }).success).toBe(false);
    expect((await edit('a.txt', 'x', 'y', { replace_all: true })).isError).toBeFalsy();
    expect(onDisk('a.txt')).toBe('y\ny\ny\n');

    fs.writeFileSync(p, 'TOKEN\nworld\n');
    await read('a.txt');
    const dollars = await edit('a.txt', 'TOKEN', 'a$&b$1c$$d');
    expect(onDisk('a.txt')).toBe('a$&b$1c$$d\nworld\n');
    expect(dollars.structuredPatch![0]).toHaveProperty('oldStart');
    expect(dollars.structuredPatch![0]).toHaveProperty('lines');

    // A no-op must say so (the model only reads the text) and leave the bytes alone.
    const noop = await edit('a.txt', 'world', 'world', { replace_all: true });
    expect(noop.isError).toBeFalsy();
    expect(noop.text).toMatch(/0 replacements|no changes|identical/i);
    expect(noop.structuredPatch).toEqual([]);
    expect(onDisk('a.txt')).toBe('a$&b$1c$$d\nworld\n');
  });

  it('Edit keeps CRLF files uniformly CRLF, even for multi-line matches and a new_string carrying its own CRLF', async () => {
    put('c.txt', 'a\r\nb\r\nc\r\n');
    await read('c.txt');
    const r = await edit('c.txt', 'a\nb', 'a\nX\nb'); // the model types LF, what it saw in Read
    expect(r.isError).toBeFalsy();
    expect(onDisk('c.txt')).toBe('a\r\nX\r\nb\r\nc\r\n');
    const changed = r.structuredPatch!.flatMap((h) => h.lines).filter((l) => l.startsWith('+') || l.startsWith('-'));
    expect(changed.some((l) => l === '+X')).toBe(true); // a one-line insertion, not whole-file churn
    expect(changed.every((l) => !l.includes('\r'))).toBe(true);
    await edit('c.txt', 'c', 'Y\r\nZ');
    expect(/[^\r]\n/.test(onDisk('c.txt'))).toBe(false); // no bare LF anywhere
    expect(onDisk('c.txt')).toBe('a\r\nX\r\nb\r\nY\r\nZ\r\n');
  });

  // Small models loop on "not found" when the file holds curly quotes, fancy dashes, non-breaking spaces or trailing
  // spaces where they typed plain ones. One normalised comparison is tried, and only if it finds exactly one place.
  it.each([
    ['curly quotes typed straight', 'a\nsay “hi” and it’s fine\nz\n', 'say "hi" and it\'s fine', 'say "bye"', 'a\nsay "bye"\nz\n', true],
    ['straight quotes in the file, curly typed', 'x = "on"\n', 'x = “on”', 'x = "off"', 'x = "off"\n', true],
    ['en/em dash and minus typed as hyphen', '2020–2021 — a − b\n', '2020-2021 - a - b', 'done', 'done\n', true],
    ['non-breaking space typed as plain', '10 km away\n', '10 km away', '5 km', '5 km\n', true],
    ['trailing spaces in the file', 'keep  \nfoo   \nbar\nkeep2\t\n', 'foo\nbar', 'X', 'keep  \nX\nkeep2\t\n', true],
    ['trailing spaces typed by the model', 'alpha\nbeta\n', 'alpha  \nbeta', 'Y', 'Y\n', true],
    ['inside a CRLF file', 'a\r\nit’s  \r\nb\r\nc\r\n', "it's\nb", 'X\nY', 'a\r\nX\r\nY\r\nc\r\n', true],
    ['an exact match leaves the rest of the file alone', 'one “q” \ntwo  \nthree\n', 'three', '3', 'one “q” \ntwo  \n3\n', false],
  ])('Edit falls back to a normalised match: %s', async (_why, content, old, neu, expected, announced) => {
    put('n.txt', content);
    await read('n.txt');
    const r = await edit('n.txt', old, neu);
    expect(r.isError).toBeFalsy();
    expect(onDisk('n.txt')).toBe(expected);
    // The note tells the model the match was approximate; an exact match says nothing of the sort.
    expect(/treating curly quotes.*as plain/i.test(r.text)).toBe(announced);
  });

  it('Edit refuses the normalised fallback when it is ambiguous, for replace_all, and for very large files', async () => {
    const notFound = /old_string not found/;
    const cases: Array<[string, string, string, object]> = [
      ['it’s one\nit’s one\n', "it's one", 'two', {}],
      ['it’s\n', "it's", 'x', { replace_all: true }],
      ['plain filler line of text\n'.repeat(Math.ceil(MAX_FOLD_CHARS / 26)) + 'say “hi”\n', 'say "hi"', 'say "bye"', {}],
    ];
    for (const [content, old, neu, extra] of cases) {
      put('n.txt', content);
      box.ctx.readRegistry.clear();
      await read('n.txt');
      const r = await edit('n.txt', old, neu, extra);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(notFound);
      expect(onDisk('n.txt')).toBe(content);
    }
    // Under the limit the same edit works, so the refusal above was the size gate, not the match.
    put('s.txt', 'x\nsay “hi”\n');
    await read('s.txt');
    expect((await edit('s.txt', 'say "hi"', 'say "bye"')).isError).toBeFalsy();
  });
});

describe('Glob', () => {
  const found = async (pattern: string, extra: object = {}) => (await GlobTool.execute({ pattern, ...extra }, box.ctx)).text;

  it('finds files by pattern: nested and top-level, no-slash patterns search everywhere, slash patterns are literal', async () => {
    for (const f of ['top.ts', 'a/b/deep.ts', 'src/f.ts', 'src/deep/g.ts', 'node_modules/pkg/ignored.ts']) put(f, '');
    const all = await found('**/*.ts');
    expect(all).toContain('top.ts');
    expect(all).toContain('a/b/deep.ts');
    expect(all).not.toContain('ignored.ts'); // node_modules is skipped
    expect(await found('*.ts')).toContain('a/b/deep.ts'); // no "/" means any folder
    const shallow = await found('src/*.ts');
    expect(shallow).toContain('src/f.ts');
    expect(shallow).not.toContain('src/deep/g.ts');
    expect(await found('src/**/*.ts')).toContain('src/deep/g.ts');
    expect(await found('**/*.nomatch')).toMatch(/No files matched/);
    expect(await found('x/**/*.ts')).toMatch(/No files matched/);
  });

  it('looks up file dates together, and keeps walk order for files of the same date', async () => {
    const same = new Date(2020, 0, 1);
    for (let i = 0; i < 100; i++) fs.utimesSync(put(`f${String(i).padStart(3, '0')}.ts`, ''), same, same);
    const real = fs.promises.stat.bind(fs.promises);
    let open = 0;
    let most = 0;
    const spy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike) => {
      most = Math.max(most, ++open);
      // Uneven finishing times, so a result kept in completion order would come out shuffled.
      await new Promise((done) => setTimeout(done, String(p).endsWith('0.ts') ? 5 : 0));
      try { return await real(p); } finally { open--; }
    }) as typeof fs.promises.stat);
    try {
      expect((await found('*.ts')).split('\n')).toEqual(fs.readdirSync(box.dir).filter((n) => n.endsWith('.ts')));
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(64);
    } finally { spy.mockRestore(); }
  });

  it('says so when a pattern is too long to read, instead of answering that nothing matched', async () => {
    const r = await GlobTool.execute({ pattern: `*${'a'.repeat(5_000)}` }, box.ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('5001 characters');
  });

  it('skips hidden files and folders unless the pattern names them', async () => {
    for (const f of ['.cache/sub/cached.ts', '.hidden.ts', 'shown.ts', '.github/workflows/ci.yml', '.other/x.yml', '.env', 'app/.env.local', 'app/config.ts', '.cache/.env']) put(f, '');
    const ts = await found('**/*.ts');
    expect(ts).toContain('shown.ts');
    expect(ts).not.toContain('cached.ts');
    expect(ts).not.toContain('.hidden.ts');
    const yml = await found('.github/**/*.yml');
    expect(yml).toContain('.github/workflows/ci.yml');
    expect(yml).not.toContain('.other/x.yml');
    const env = await found('**/.env*');
    expect(env).toContain('app/.env.local');
    expect(env).not.toContain('config.ts');
    expect(env).not.toContain('.cache/.env');
    // The surprising no-slash rule is stated where the model fills it in.
    expect(shapeOf(GlobTool.inputSchema).pattern.description).toMatch(/no "\/"/);
    expect(GlobTool.description).toMatch(/hidden files and folders are skipped unless the pattern names them/i);
  });

  it('expands brace alternatives, rejects nested braces by name, and tells a missing folder from an empty one', async () => {
    for (const f of ['a.ts', 'b.kt', 'c.toml', 'd.json', 'b.spec.ts']) put(f, '');
    const braces = await found('**/*.{ts,kt,toml}');
    for (const f of ['a.ts', 'b.kt', 'c.toml']) expect(braces).toContain(f);
    expect(braces).not.toContain('d.json');
    const twoGroups = await GlobTool.execute({ pattern: '{a,b}*.{ts,tsx}' }, box.ctx);
    expect(twoGroups.isError).toBeFalsy(); // two separate groups are not "nested"
    expect(twoGroups.text).toContain('a.ts');
    const nested = await GlobTool.execute({ pattern: '**/*.{a,{b,c}}' }, box.ctx);
    expect(nested.isError).toBe(true);
    expect(nested.text).toMatch(/nested/i);

    const ghost = await GlobTool.execute({ pattern: '*.ts', path: 'ghost-dir' }, box.ctx);
    expect(ghost.isError).toBe(true);
    expect(ghost.text).toMatch(/does not exist/);
    fs.mkdirSync(path.join(box.dir, 'empty'));
    const empty = await GlobTool.execute({ pattern: '*.nomatch', path: 'empty' }, box.ctx);
    expect(empty.isError).toBeFalsy();
    expect(empty.text).toMatch(/No files matched/);
  });
});

describe('Grep', () => {
  const grep = (input: object, c: ToolContext = box.ctx) => GrepTool.execute({ pattern: 'x', ...input } as any, c);

  it('shows matching lines with numbers and context, says plainly when nothing matches, and runs ripgrep in the workspace', async () => {
    put('a.txt', 'nope\nfindme here\nnope\n');
    spawnSpy.mockClear();
    const hit = await grep({ pattern: 'findme', output_mode: 'content' });
    expect(hit.isError).toBeFalsy();
    expect(hit.text).toMatch(/2:.*findme/);
    // Regression: rg must get an explicit cwd, never inherit the packaged app's unusable ambient one.
    const rgCall = spawnSpy.mock.calls.find((c) => Array.isArray(c[1]) && c[1].includes('findme'));
    expect((rgCall![2] as { cwd?: string }).cwd).toBe(box.ctx.cwd);
    const none = await grep({ pattern: 'zzzznotpresent', output_mode: 'content' });
    expect(none.isError).toBeFalsy();
    expect(none.text).toMatch(/No matches/);

    put('ctx.txt', 'one\ntwo\nMATCH\nfour\nfive\n');
    const both = (await grep({ pattern: 'MATCH', path: 'ctx.txt', output_mode: 'content', '-C': 1 })).text;
    expect(both).toContain('two');
    expect(both).toContain('four');
    expect(both).not.toContain('one');
    expect(both).not.toContain('five');
    const after = (await grep({ pattern: 'MATCH', path: 'ctx.txt', output_mode: 'content', '-A': 2, '-B': 0 })).text;
    expect(after).toContain('five');
    expect(after).not.toContain('two');
  });

  it('each search option reaches ripgrep and changes the result; omitted options pass nothing', async () => {
    put('a.txt', 'FindMe here\ncall foo.bar(x)\ncall fooXbar(x)\nstart\nmiddle\nend\n');
    put('a.ts', 'needle\n');
    put('b.txt', 'needle\n');
    expect((await grep({ pattern: 'findme', output_mode: 'content' })).text).toMatch(/No matches/);
    spawnSpy.mockClear();
    expect((await grep({ pattern: 'findme', output_mode: 'content', ignore_case: true })).text).toMatch(/1:FindMe here/);
    expect(rgArgsFor('findme')).toContain('-i');

    spawnSpy.mockClear();
    const lit = await grep({ pattern: 'foo.bar(', output_mode: 'content', literal: true });
    expect(lit.text).toMatch(/foo\.bar\(x\)/);
    expect(lit.text).not.toMatch(/fooXbar/);
    expect(rgArgsFor('foo.bar(')).toContain('-F');

    spawnSpy.mockClear();
    const typed = await grep({ pattern: 'needle', type: 'ts' });
    expect(typed.text).toContain('a.ts');
    expect(typed.text).not.toContain('b.txt');
    expect(rgArgsFor('needle')).toContain('--type=ts'); // one token, so a value can never read as a flag
    const bad = await grep({ pattern: 'needle', type: 'notatype' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('unrecognized file type: notatype'); // ripgrep's own words
    expect(bad.text).toMatch(/glob/); // and the way out

    expect((await grep({ pattern: 'start.*end', output_mode: 'content' })).text).toMatch(/No matches/);
    spawnSpy.mockClear();
    expect((await grep({ pattern: 'start.*end', output_mode: 'content', multiline: true })).text).toMatch(/start/);
    expect(rgArgsFor('start.*end')).toEqual(expect.arrayContaining(['-U', '--multiline-dotall']));

    spawnSpy.mockClear();
    await grep({ pattern: 'plain' });
    const args = rgArgsFor('plain');
    for (const flag of ['-i', '-F', '-U', '--multiline-dotall']) expect(args).not.toContain(flag);
    expect(args.some((a) => a.startsWith('--type='))).toBe(false);
    // The permission subject is the search path, unaffected by the flags.
    expect(GrepTool.permissionSubject({ pattern: 'x', ignore_case: true, literal: true, type: 'ts', multiline: true } as any)).toBe('.');
    expect(GrepTool.permissionSubject({ pattern: 'x', path: 'src', ignore_case: true } as any)).toBe('src');
  });

  it('counts are exhaustive and a hit on the result cap says so, even for a single file', async () => {
    put('big.ts', Array.from({ length: 2_400 }, (_, i) => `export const value${i} = ${i};`).join('\n') + '\n');
    const count = await grep({ pattern: 'export const value', output_mode: 'count' });
    expect(count.text).toContain('2400');
    expect(count.text).not.toContain(':500');
    put('single.ts', Array.from({ length: 600 }, (_, i) => `MATCH line ${i}`).join('\n') + '\n');
    const capped = await grep({ pattern: 'MATCH', path: 'single.ts', output_mode: 'content' });
    expect(capped.text).toContain('Note:');
    expect(capped.text).toContain('single.ts');
  });

  it('a user interrupt is a cancellation error, and a failure to start ripgrep names the folder', async () => {
    for (let i = 0; i < 200; i++) put(`f${i}.txt`, Array.from({ length: 500 }, () => 'needle line here').join('\n'));
    const ac = new AbortController();
    const pending = grep({ pattern: 'needle', output_mode: 'content' }, makeCtx(box.dir, ac.signal));
    ac.abort();
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Canceled.*interrupted/);

    // A FILE as the working folder forces spawn to throw; the error must name it, not a bare ENOTDIR.
    const fileCwd = put('not-a-dir.txt', 'x');
    const bad = await grep({ pattern: 'findme', output_mode: 'content' }, makeCtx(fileCwd));
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/could not start ripgrep/);
    expect(bad.text).toContain(fileCwd);
  });

  it('finds the real ripgrep binary when the app is packaged (asar) and leaves other paths alone', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rgpath-'));
    try {
      const tail = ['node_modules', '@vscode', 'ripgrep-linux-x64', 'bin', 'rg'];
      const unpacked = path.join(root, 'app.asar.unpacked', ...tail);
      fs.mkdirSync(path.dirname(unpacked), { recursive: true });
      fs.writeFileSync(unpacked, '#!/bin/sh\n');
      expect(resolveRgPath(path.join(root, 'app.asar', ...tail))).toBe(unpacked);
      expect(resolveRgPath(unpacked)).toBe(unpacked); // no double ".unpacked"
      fs.rmSync(path.join(root, 'app.asar.unpacked'), { recursive: true });
      const asar = path.join(root, 'app.asar', ...tail);
      expect(resolveRgPath(asar)).toBe(asar); // unpacked copy absent: keep the real path for the error
      expect(resolveRgPath('/home/dev/node_modules/@vscode/ripgrep-linux-x64/bin/rg')).toBe('/home/dev/node_modules/@vscode/ripgrep-linux-x64/bin/rg');
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });
});

describe('search deadline and parameter descriptions', () => {
  it('Grep and Glob share one deadline, and a Grep stuck on an unreadable file ends at it without aborting the turn', async () => {
    expect((GrepTool as any).caps?.timeoutMs).toBe(SEARCH_TIMEOUT_MS);
    expect((GlobTool as any).caps?.timeoutMs).toBe(SEARCH_TIMEOUT_MS);
    if (process.platform === 'win32') return; // a FIFO nobody writes to stands in for a hung network mount (POSIX only)
    childProcess.execFileSync('mkfifo', [path.join(box.dir, 'stuck-pipe')]);
    const turn = new AbortController();
    const r = await GrepTool.execute({ pattern: 'x', path: 'stuck-pipe' }, { ...makeCtx(box.dir, turn.signal), toolTimeoutMs: 200 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Grep timed out after/);
    expect(turn.signal.aborted).toBe(false);
  });

  it('every Grep and Glob parameter is described, and "path" is described identically on both', () => {
    const grep = shapeOf(GrepTool.inputSchema);
    const glob = shapeOf(GlobTool.inputSchema);
    for (const shape of [grep, glob]) for (const key of Object.keys(shape)) expect(shape[key].description, key).toBeTruthy();
    expect(grep.path.description).toBe(glob.path.description);
  });
});

describe('guards: where a miss really is', () => {
  // A model that just cd-ed Bash elsewhere may assume Read/Glob/Grep followed it; they resolve from the workspace root.
  it.each([
    ['Read', ReadTool, 'note.txt', 'file', (p: string) => ({ file_path: p })],
    ['Glob', GlobTool, 'inner', 'dir', (p: string) => ({ pattern: '*.ts', path: p })],
    ['Grep', GrepTool, 'app.toml', 'file', (p: string) => ({ pattern: 'port', path: p })],
  ] as const)('%s names the path when it exists under the shell\'s folder, and stays quiet otherwise', async (_name, tool, entry, kind, args) => {
    const shellCwd = path.join(box.dir, 'sub');
    fs.mkdirSync(shellCwd);
    const target = path.join(shellCwd, entry);
    if (kind === 'dir') fs.mkdirSync(target); else fs.writeFileSync(target, 'port = 1\n');
    const run = (input: object, c: ToolContext) => (tool as any).execute(input, c) as Promise<ToolResultPayload>;
    const hinted = await run(args(entry), { ...box.ctx, shellCwd });
    expect(hinted.isError).toBe(true);
    expect(hinted.text).toContain(target);
    expect(hinted.text).toContain(shellCwd);
    const HINT = "relative to the shell's current directory";
    for (const [file, c] of [['ghost', { ...box.ctx, shellCwd }], [entry, { ...box.ctx, shellCwd: box.dir }], [path.join(box.dir, 'ghost-abs.txt'), { ...box.ctx, shellCwd }]] as const) {
      const quiet = await run(args(file), c);
      expect(quiet.isError).toBe(true);
      expect(quiet.text).not.toContain(HINT);
    }
  });

  it('the hint helpers name a path only when confirmed to exist, and are silent for absolute paths, equal roots or no shell folder', () => {
    const shellCwd = path.join(box.dir, 'sub');
    fs.mkdirSync(shellCwd);
    fs.writeFileSync(path.join(shellCwd, 'note.txt'), '');
    fs.writeFileSync(path.join(box.dir, 'app.toml'), '');
    const exists = (p: string) => fs.existsSync(p);
    const hint = shellCwdMissHint('note.txt', { cwd: box.dir, shellCwd }, exists);
    expect(hint).toContain(path.join(shellCwd, 'note.txt'));
    expect(hint).toContain(shellCwd);
    expect(shellCwdMissHint('ghost.txt', { cwd: box.dir, shellCwd }, exists)).toBe('');
    expect(shellCwdMissHint(path.join(box.dir, 'abs.txt'), { cwd: box.dir, shellCwd }, () => true)).toBe('');
    expect(shellCwdMissHint('note.txt', { cwd: box.dir, shellCwd: box.dir }, () => true)).toBe('');
    expect(shellCwdMissHint('note.txt', { cwd: box.dir }, () => true)).toBe('');
    const mirror = workspaceRootMissHint('app.toml', shellCwd, { cwd: box.dir }, exists);
    expect(mirror).toContain(path.join(box.dir, 'app.toml'));
    expect(mirror).toContain(box.dir);
    expect(workspaceRootMissHint('app.toml', box.dir, { cwd: box.dir }, () => true)).toBe('');
  });
});

