import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as childProcess from 'child_process';

// Spy on spawn to pin Grep's options while the real search still runs. Stubbing
// process.cwd() would not work: spawn reads the native cwd.
const spawnSpy = vi.fn();
vi.mock('child_process', async (importActual) => {
  const actual = await importActual<typeof import('child_process')>();
  return {
    ...actual,
    spawn: (...args: any[]) => {
      spawnSpy(...args);
      return (actual.spawn as any)(...args);
    },
  };
});
import { ReadTool, readSizeError, MAX_READ_BYTES } from '../src/main/harness/tools/read';
import { WriteTool } from '../src/main/harness/tools/write';
import { EditTool, MAX_FOLD_CHARS } from '../src/main/harness/tools/edit';
import { BashTool, rebaseReportedCwd } from '../src/main/harness/tools/bash';
import { GlobTool } from '../src/main/harness/tools/glob';
import { GrepTool, resolveRgPath } from '../src/main/harness/tools/grep';
import { TodoWriteTool } from '../src/main/harness/tools/todo-write';
import { shellCwdMissHint, workspaceRootMissHint } from '../src/main/harness/tools/guards';
import type { ToolContext } from '../src/main/harness/tools/types';
import { pngHeader } from './helpers/image-fixtures';
import { IMAGE_LIMITS_OPENAI } from '../src/main/harness/capability-profile';
import { defineTool, SEARCH_TIMEOUT_MS } from '../src/main/harness/tools/registry';
import type { ToolResultPayload } from '../src/main/harness/tools/types';

// WHY: defineTool types `inputSchema` as the generic ZodType, but every tool here
// is built from z.object(...), and these tests read its per-field `.shape`.
const shapeOf = (schema: unknown) => (schema as { shape: Record<string, { description?: string }> }).shape;
// WHY: Bash's execute() also returns `truncated` (see bash.ts's payload type), but
// the registry types every tool's return as the narrower ToolResultPayload.
type BashResult = ToolResultPayload & { truncated: boolean };

// Each test gets a fresh tmp sandbox + fresh ToolContext (readRegistry/todos maps),
// so read-before-edit state never leaks between cases.
let dir: string;
let ctx: ToolContext;

// Per process: Bash spills land in a fixed os.tmpdir() path outside the HOME
// sandbox, so a shared id lets concurrent runs delete each other's files.
const TEST_SESSION_ID = `test-${process.pid}`;

function makeCtx(cwd: string, signal?: AbortSignal): ToolContext {
  return {
    sessionId: TEST_SESSION_ID,
    cwd,
    signal: signal ?? new AbortController().signal,
    readRegistry: new Map(),
    todos: [],
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-tools-'));
  ctx = makeCtx(dir);
});
afterEach(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  } catch {
    /* best-effort */
  }
});

describe('Read', () => {
  it('returns numbered lines', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\nbravo\ncharlie\n');
    const r = await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('     1\talpha');
    expect(r.text).toContain('     2\tbravo');
    expect(r.text).toContain('     3\tcharlie');
  });

  it('paging trailer appears when more lines remain (offset/limit)', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join('\n');
    fs.writeFileSync(path.join(dir, 'big.txt'), lines);
    const r = await ReadTool.execute({ file_path: 'big.txt', offset: 1, limit: 5 }, ctx);
    expect(r.text).toContain('     1\tline1');
    expect(r.text).toContain('     5\tline5');
    expect(r.text).not.toContain('line6');
    expect(r.text).toMatch(/use offset=6 to continue/);
  });

  it('refuses binary files', async () => {
    fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0x41, 0x00, 0x42]));
    const r = await ReadTool.execute({ file_path: 'bin' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('binary file');
  });

  it('registers the file in readRegistry', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    // canonicalize lower-cases the whole path on win32
    const key = process.platform === 'win32'
      ? path.resolve(dir, 'a.txt').replace(/\\/g, '/').toLowerCase()
      : path.resolve(dir, 'a.txt');
    expect(ctx.readRegistry.has(key)).toBe(true);
  });

  it('size guard refuses files over MAX_READ_BYTES with an actionable message', () => {
    // Unit-test the exact refusal branch without writing a 50 MB fixture.
    expect(readSizeError(1000, 'small.log')).toBeNull();
    expect(readSizeError(MAX_READ_BYTES, 'edge.log')).toBeNull();
    const msg = readSizeError(MAX_READ_BYTES + 1, 'huge.log');
    expect(msg).toBeTruthy();
    expect(msg).toContain('huge.log');
    expect(msg).toContain('limit 50 MB');
    expect(msg).toMatch(/Grep|head\/tail/);
  });

  it('trailer line count is honest for a file ending in \\n (no phantom line)', async () => {
    fs.writeFileSync(path.join(dir, 't.txt'), 'a\nb\nc\n'); // 3 real lines, trailing \n
    const r = await ReadTool.execute({ file_path: 't.txt', offset: 1, limit: 2 }, ctx);
    // 3 total, not 4 — the phantom empty split element is dropped.
    expect(r.text).toContain('of 3 lines —');
    expect(r.text).not.toContain('of 4');
  });

  it('offset past EOF returns a friendly message, not empty text', async () => {
    fs.writeFileSync(path.join(dir, 't.txt'), 'a\nb\nc\n');
    const r = await ReadTool.execute({ file_path: 't.txt', offset: 99 }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('offset 99 is past the end of the file (3 lines)');
  });

  // Refusals use two prefixes only: "Read rejected:" (will not read this file)
  // and "Read failed:" (bad request), matching registry.ts.
  it('unifies Read refusals into two dialects: "Read rejected:" for a file we refuse to read at all, "Read failed:" for a bad request', async () => {
    fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0x41, 0x00, 0x42]));
    const binR = await ReadTool.execute({ file_path: 'bin' }, ctx);
    expect(binR.isError).toBe(true);
    expect(binR.text.startsWith('Read rejected:')).toBe(true);

    fs.writeFileSync(path.join(dir, 't2.txt'), 'a\nb\nc\n');
    const eofR = await ReadTool.execute({ file_path: 't2.txt', offset: 99 }, ctx);
    expect(eofR.isError).toBe(true);
    expect(eofR.text.startsWith('Read failed:')).toBe(true);

    const sizeMsg = readSizeError(MAX_READ_BYTES + 1, 'huge.log');
    expect(sizeMsg).toBeTruthy();
    expect(sizeMsg!.startsWith('Read rejected:')).toBe(true);
  });

  it('Read declares bounds with an offset hint when a page is partial', async () => {
    const f = path.join(dir, 'big.txt');
    fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'));
    const r = await ReadTool.execute({ file_path: f, offset: 1, limit: 20 }, ctx);
    expect(r.text).toContain('[showing 20 of 100 lines — use offset=21 to continue]');
  });

  it('Read declares no bounds when the whole file fits', async () => {
    const f = path.join(dir, 'small.txt');
    fs.writeFileSync(f, 'a\nb\nc');
    const r = await ReadTool.execute({ file_path: f }, ctx);
    expect(r.text).not.toContain('[showing');
  });

  // Read resolves from the workspace root while Bash's cwd moves with `cd`; a
  // miss should name the file under the shell's cwd.
  describe('shell-cwd miss hint (Grok 4.5 / Qwen 3.8 Max asymmetry)', () => {
    it('names the path when it exists relative to the persisted shell cwd', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const target = path.join(shellCwd, 'note.txt');
      fs.writeFileSync(target, 'hello');
      const c: ToolContext = { ...ctx, shellCwd };
      const r = await ReadTool.execute({ file_path: 'note.txt' }, c);
      expect(r.isError).toBe(true);
      expect(r.text.startsWith('Read failed: ENOENT')).toBe(true);
      expect(r.text).toContain(target);
      expect(r.text).toContain(shellCwd);
    });

    it('adds no hint when the file exists nowhere', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const c: ToolContext = { ...ctx, shellCwd };
      const r = await ReadTool.execute({ file_path: 'ghost.txt' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });

    it('adds no hint for an absolute-path miss', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const c: ToolContext = { ...ctx, shellCwd };
      const absGhost = path.join(dir, 'ghost-abs.txt');
      const r = await ReadTool.execute({ file_path: absGhost }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });

    it('adds no hint when the shell cwd equals the workspace root', async () => {
      const c: ToolContext = { ...ctx, shellCwd: dir };
      const r = await ReadTool.execute({ file_path: 'ghost.txt' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });
  });
});

describe('Read: image delivery', () => {
  it('returns the image path in payload.images for a vision model', async () => {
    const p = path.join(dir, 'shot.png');
    fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true });
    expect(r.isError).toBeFalsy();
    expect(r.images).toEqual([p]);
    expect(r.text).toContain('Read image');
    expect(r.text).toContain('image/png');
  });

  it('refuses honestly for a non-vision model (no images field)', async () => {
    const p = path.join(dir, 'shot2.png');
    fs.writeFileSync(p, Buffer.from([1]));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: false });
    expect(r.isError).toBe(true);
    expect(r.images).toBeUndefined();
    expect(r.text).toContain('cannot view images');
  });

  it('for a local model says vision is not set up and where to look', async () => {
    const p = path.join(dir, 'shot3.png');
    fs.writeFileSync(p, Buffer.from([1]));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: false, localEngine: true });
    expect(r.text).toContain('vision is not set up for this local model');
    expect(r.text).toContain('Assistant settings → Local models');
  });

  // Card #368: the person is told the one button that fixes it, when there is one.
  it.each([
    [{ state: 'available', bytes: 931_000_000 }, '"Add vision (0.9 GB)"'],
    [{ state: 'ready', bytes: 1 }, 'added after this chat started'],
    [{ state: 'none', bytes: null }, 'no vision file was found'],
  ] as const)('says what a local model with vision %o can do about a picture', async (vision, words) => {
    const p = path.join(dir, 'shot4.png');
    fs.writeFileSync(p, Buffer.from([1]));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: false, localEngine: true, localVision: async () => vision });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(words);
  });

  it('refuses an undeliverable image format by name, never promising it', async () => {
    const p = path.join(dir, 'vector.svg');
    fs.writeFileSync(p, '<svg/>');
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true });
    expect(r.isError).toBe(true);
    // Assert the refusal wording: the echoed path alone contains 'svg'.
    expect(r.text).toMatch(/cannot be delivered/i);
    expect(r.text).toContain('svg');
    expect(r.images).toBeUndefined();
  });

  it('refuses an oversized image with the real size and limit', async () => {
    const p = path.join(dir, 'huge.png');
    fs.writeFileSync(p, Buffer.alloc(11 * 1024 * 1024));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/11\.5 MB.*10\.5 MB/s);
    // A refusal must not also promise the image.
    expect(r.images).toBeUndefined();
  });

  it('promises the PREPARED file for an over-limit picture and discloses the downscale', async () => {
    const p = path.join(dir, 'contact.png');
    fs.writeFileSync(p, pngHeader(2904, 17528));
    const small = path.join(dir, 'cache', 'abc-contact.png');
    fs.mkdirSync(path.dirname(small)); fs.writeFileSync(small, pngHeader(1221, 7372));
    const prepare = vi.fn(async () => ({ kind: 'prepared' as const, path: small, mediaType: 'image/png' as const, width: 2904, height: 17528, preparedWidth: 1221, preparedHeight: 7372 }));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true, imageLimits: IMAGE_LIMITS_OPENAI, services: { images: { prepare, preparedPathFor: () => null } } });
    expect(r.isError).toBeFalsy();
    expect(prepare).toHaveBeenCalledWith(p, IMAGE_LIMITS_OPENAI);
    expect(r.images).toEqual([small]);
    expect(r.imageLabels).toEqual(['contact.png']);
    expect(r.text).toBe(`Read image ${p} (2904×17528 px, shown downscaled to 1221×7372, 42% of original; small text may be unreadable — Read individual screenshots or crops for detail).`);
  });

  it('an in-budget picture is promised as-is with today’s text; prepare() is consulted once and says unchanged', async () => {
    const p = path.join(dir, 'ok.png');
    fs.writeFileSync(p, pngHeader(640, 480));
    const prepare = vi.fn(async () => ({ kind: 'unchanged' as const, width: 640, height: 480 }));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true, services: { images: { prepare, preparedPathFor: () => null } } });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(r.images).toEqual([p]);
    expect(r.text).toContain('Read image');
    expect(r.text).toContain('image/png');
  });

  it('a refusal from the preparer is an honest Read rejection that promises nothing', async () => {
    const p = path.join(dir, 'vast.png');
    fs.writeFileSync(p, pngHeader(20000, 20000));
    const reason = 'is 20000×20000 px — too large to downscale for the model (over 80 megapixels). Crop or shrink it with Bash (e.g. magick in.png -resize 4000x4000 out.png) and Read the copy.';
    const prepare = vi.fn(async () => ({ kind: 'refused' as const, reason, width: 20000, height: 20000 }));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true, services: { images: { prepare, preparedPathFor: () => null } } });
    expect(r.isError).toBe(true);
    expect(r.images).toBeUndefined();
    expect(r.text).toBe(`Read rejected: ${p} ${reason}`);
  });

  it('with no preparer wired (tests, one-off contexts) the path is promised and the DRIVER’s gate decides', async () => {
    const p = path.join(dir, 'contact2.png');
    fs.writeFileSync(p, pngHeader(2904, 17528));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: true });
    expect(r.images).toEqual([p]);
  });

  it('a model without vision gets the existing refusal and the preparer is never asked', async () => {
    const p = path.join(dir, 'contact3.png');
    fs.writeFileSync(p, pngHeader(2904, 17528));
    const prepare = vi.fn(async () => ({ kind: 'unchanged' as const }));
    const r = await ReadTool.execute({ file_path: p }, { ...makeCtx(dir), supportsVision: false, services: { images: { prepare, preparedPathFor: () => null } } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('cannot view images');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('advertises image reading only to vision models', () => {
    // These phrases are what make a vision model try an image read.
    expect(ReadTool.descriptionFor!({ supportsVision: true })).toMatch(/actual picture/);
    expect(ReadTool.descriptionFor!({ supportsVision: true })).toMatch(/screenshot/);
    expect(ReadTool.descriptionFor!({ supportsVision: false })).toBeUndefined();
  });

  it('advertises image reading in the SHORT description too, for simplified presentation', () => {
    // A small model that only sees shortDescription must still learn that Read
    // returns images.
    expect(ReadTool.shortDescriptionFor!({ supportsVision: true })).toMatch(/come back as the actual picture/);
    expect(ReadTool.shortDescriptionFor!({ supportsVision: false })).toBeUndefined();
  });
});

describe('Edit', () => {
  it('rejects an edit without a prior Read', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/read .* first/i);
  });

  it('refuses to edit a non-UTF-8 file and leaves its bytes untouched', async () => {
    const p = path.join(dir, 'latin1.txt');
    const bytes = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from('\nhello\n')]);
    fs.writeFileSync(p, bytes);
    await ReadTool.execute({ file_path: 'latin1.txt' }, ctx);
    const r = await EditTool.execute({ file_path: 'latin1.txt', old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    expect(fs.readFileSync(p).equals(bytes)).toBe(true);
  });

  // The gate compares CONTENTS, not mtimes.
  it('rejects an edit when the file’s contents changed since Read, even with the SAME mtime', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'hello\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    // A real outside edit inside one clock tick: rewrite the bytes, then put
    // the ORIGINAL timestamp back — an mtime check would wave this through.
    const { atime, mtime } = fs.statSync(p);
    fs.writeFileSync(p, 'hello world\n');
    fs.utimesSync(p, atime, mtime);
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    // Must name the mechanism, not just "changed" — the gate's invisibility is
    // what four round-8 models misdiagnosed.
    expect(r.text).toMatch(/changed on disk since you last Read or Wrote it/i);
    expect(r.text).toMatch(/contents no longer match/i);
    expect(fs.readFileSync(p, 'utf8')).toBe('hello world\n');
  });

  it('allows an edit after a touch or checkout that changed no bytes (mtime moved, contents did not)', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'hello\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(p, future, future);
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('bye\n');
  });

  it('non-unique old_string message includes the count', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\nx\nx\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'x', new_string: 'y' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('matches 3 times');
  });

  it('refuses an empty old_string instead of inserting text between every character', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'abc');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    expect(EditTool.inputSchema.safeParse({ file_path: 'a.txt', old_string: '', new_string: 'X', replace_all: true }).success).toBe(false);
    expect(fs.readFileSync(p, 'utf8')).toBe('abc');
  });

  it('replace_all replaces every occurrence', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'x\nx\nx\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'x', new_string: 'y', replace_all: true }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('y\ny\ny\n');
  });

  // One stray Windows ending turned every line of a Unix file into CRLF on a one-line edit.
  it('a single stray CRLF does not rewrite every line: the majority ending wins', async () => {
    const { preserveFormat } = await import('../src/main/harness/tools/edit');
    expect(preserveFormat('#!/bin/sh\r\necho one\necho two\n', '#!/bin/sh\necho 1\necho two\n')).toBe('#!/bin/sh\necho 1\necho two\n');
    expect(preserveFormat('a\r\nb\r\nc\n', 'a\nB\nc\n')).toBe('a\r\nB\r\nc\r\n');
  });

  it('preserves CRLF line endings after an edit', async () => {
    const p = path.join(dir, 'crlf.txt');
    fs.writeFileSync(p, 'a\r\nb\r\n');
    await ReadTool.execute({ file_path: 'crlf.txt' }, ctx);
    const r = await EditTool.execute({ file_path: 'crlf.txt', old_string: 'b', new_string: 'c' }, ctx);
    expect(r.isError).toBeFalsy();
    const after = fs.readFileSync(p, 'utf8');
    expect(after).toBe('a\r\nc\r\n');
    expect(after).toContain('\r\n');
  });

  it('multi-line edit on a CRLF file matches in LF space and preserves CRLF', async () => {
    const p = path.join(dir, 'multi.txt');
    fs.writeFileSync(p, 'a\r\nb\r\nc\r\n');
    await ReadTool.execute({ file_path: 'multi.txt' }, ctx);
    // old_string/new_string use \n (what the model sees in Read output) — must match
    // despite the file's invisible \r, and the write must stay CRLF end-to-end.
    const r = await EditTool.execute({ file_path: 'multi.txt', old_string: 'a\nb', new_string: 'a\nX\nb' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('a\r\nX\r\nb\r\nc\r\n');
    // Hunks reflect the one-line insertion, not a whole-file line-ending churn.
    expect(r.structuredPatch).toBeDefined();
    expect(r.structuredPatch!.length).toBeGreaterThan(0);
    const changed = r.structuredPatch!.flatMap((h) => h.lines).filter((l) => l.startsWith('+') || l.startsWith('-'));
    expect(changed.every((l) => !l.includes('\r'))).toBe(true);
    expect(changed.some((l) => l === '+X')).toBe(true);
  });

  it('keeps a CRLF file uniformly CRLF even when new_string contains \\r\\n', async () => {
    const p = path.join(dir, 'crlf2.txt');
    fs.writeFileSync(p, 'a\r\nb\r\nc\r\n');
    await ReadTool.execute({ file_path: 'crlf2.txt' }, ctx);
    // new_string carries its own \r\n — the file must not go mixed-ending.
    const r = await EditTool.execute({ file_path: 'crlf2.txt', old_string: 'b', new_string: 'X\r\nY' }, ctx);
    expect(r.isError).toBeFalsy();
    const bytes = fs.readFileSync(p, 'utf8');
    expect(bytes).toBe('a\r\nX\r\nY\r\nc\r\n');
    // No bare LF anywhere (every \n is preceded by \r) → uniform CRLF.
    expect(/[^\r]\n/.test(bytes)).toBe(false);
    expect(bytes.startsWith('\n')).toBe(false);
  });

  it('returns non-empty structuredPatch hunks', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'hello\nworld\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'world', new_string: 'there' }, ctx);
    expect(r.structuredPatch).toBeDefined();
    expect(r.structuredPatch!.length).toBeGreaterThan(0);
    expect(r.structuredPatch![0]).toHaveProperty('oldStart');
    expect(r.structuredPatch![0]).toHaveProperty('lines');
  });

  it('inserts a new_string containing $& literally (String.replace footgun)', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'TOKEN\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const r = await EditTool.execute({ file_path: 'a.txt', old_string: 'TOKEN', new_string: 'a$&b$1c$$d' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('a$&b$1c$$d\n');
  });

  // The model only reads r.text, so a no-op edit must say nothing changed.
  it('reports zero changes explicitly for a no-op edit (old_string === new_string)', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'shared token\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const r = await EditTool.execute(
      { file_path: 'a.txt', old_string: 'shared token', new_string: 'shared token', replace_all: true },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toBe('Edited a.txt.');
    expect(r.text).toMatch(/0 replacements|no changes|identical/i);
    expect(r.structuredPatch).toEqual([]);
    // The file's bytes are untouched -- no pointless rewrite of identical content.
    expect(fs.readFileSync(p, 'utf8')).toBe('shared token\n');
  });

  // Small models loop on "old_string not found" over curly quotes, dashes, NBSPs
  // or trailing spaces. One normalised retry, only for exactly one match, and it says so.
  describe('normalised fallback when old_string is not found exactly', () => {
    const NORMALISED = /after treating curly quotes, Unicode dashes and non-breaking spaces as plain/i;
    const edit = async (content: string, old_string: string, new_string: string, extra: { replace_all?: boolean } = {}) => {
      const p = path.join(dir, 'n.txt');
      fs.writeFileSync(p, content);
      await ReadTool.execute({ file_path: 'n.txt' }, ctx);
      const r = await EditTool.execute({ file_path: 'n.txt', old_string, new_string, ...extra }, ctx);
      return { r, after: fs.readFileSync(p, 'utf8') };
    };

    it('matches curly single and double quotes typed as straight ones, and inserts new_string exactly as given', async () => {
      const { r, after } = await edit('a\nsay “hi” and it’s fine\nz\n', 'say "hi" and it\'s fine', 'say "bye"');
      expect(r.isError).toBeFalsy();
      expect(after).toBe('a\nsay "bye"\nz\n');
      expect(r.text).toMatch(NORMALISED);
    });

    it('matches straight quotes in the file when the model typed curly ones', async () => {
      const { r, after } = await edit('x = "on"\n', 'x = “on”', 'x = "off"');
      expect(r.isError).toBeFalsy();
      expect(after).toBe('x = "off"\n');
    });

    it('matches en dash, em dash and minus sign typed as a hyphen', async () => {
      const { r, after } = await edit('2020–2021 — a − b\n', '2020-2021 - a - b', 'done');
      expect(r.isError).toBeFalsy();
      expect(after).toBe('done\n');
    });

    it('matches a non-breaking space typed as a plain space', async () => {
      const { r, after } = await edit('10 km away\n', '10 km away', '5 km');
      expect(r.isError).toBeFalsy();
      expect(after).toBe('5 km\n');
    });

    it('ignores trailing spaces at line ends on either side, keeping the rest of the file byte-for-byte', async () => {
      const { r, after } = await edit('keep  \nfoo   \nbar\nkeep2\t\n', 'foo\nbar', 'X');
      expect(r.isError).toBeFalsy();
      expect(after).toBe('keep  \nX\nkeep2\t\n');
      const back = await edit('alpha\nbeta\n', 'alpha  \nbeta', 'Y');
      expect(back.r.isError).toBeFalsy();
      expect(back.after).toBe('Y\n');
    });

    it('refuses as before when the normalised text matches in more than one place', async () => {
      const content = 'it’s one\nit’s one\n';
      const { r, after } = await edit(content, "it's one", 'two');
      expect(r.isError).toBe(true);
      expect(r.text).toBe('Edit failed: old_string not found. Re-Read the file and copy the exact text, including whitespace.');
      expect(after).toBe(content);
    });

    it('does not use the fallback for replace_all', async () => {
      const content = 'it’s\n';
      const { r, after } = await edit(content, "it's", 'x', { replace_all: true });
      expect(r.isError).toBe(true);
      expect(after).toBe(content);
    });

    it('leaves an exact match exactly as before: plain result text, no normalising of the rest of the file', async () => {
      const content = 'one “q” \ntwo  \nthree\n';
      const { r, after } = await edit(content, 'three', '3');
      expect(r.isError).toBeFalsy();
      expect(r.text).toBe('Edited n.txt.');
      expect(after).toBe('one “q” \ntwo  \n3\n');
    });

    it('keeps a CRLF file CRLF through a normalised match', async () => {
      const { r, after } = await edit('a\r\nit’s  \r\nb\r\nc\r\n', "it's\nb", 'X\nY');
      expect(r.isError).toBeFalsy();
      expect(after).toBe('a\r\nX\r\nY\r\nc\r\n');
      expect(r.text).toMatch(NORMALISED);
    });

    it('skips the fallback for a file over the size limit: plain "not found", the file untouched', async () => {
      // Just over the limit; the one curly-quoted line would match after folding.
      const filler = 'plain filler line of text\n'.repeat(Math.ceil(MAX_FOLD_CHARS / 26));
      const content = filler + 'say “hi”\n';
      expect(content.length).toBeGreaterThan(MAX_FOLD_CHARS);
      const { r, after } = await edit(content, 'say "hi"', 'say "bye"');
      expect(r.isError).toBe(true);
      expect(r.text).toBe('Edit failed: old_string not found. Re-Read the file and copy the exact text, including whitespace.');
      expect(after).toBe(content);
      // Under the limit the same edit is found, so the refusal above is the gate, not the match.
      const small = await edit('x\nsay “hi”\n', 'say "hi"', 'say "bye"');
      expect(small.r.isError).toBeFalsy();
    });
  });
});

describe('Write', () => {
  it('rejects overwriting an existing file without a prior Read', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'old\n');
    const r = await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Read it first/i);
  });

  it('creates parent directories', async () => {
    const r = await WriteTool.execute({ file_path: 'deep/nested/x.txt', content: 'hi\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'deep/nested/x.txt'), 'utf8')).toBe('hi\n');
  });

  it('attaches a structuredPatch for a new file', async () => {
    const r = await WriteTool.execute({ file_path: 'x.txt', content: 'line1\nline2\n' }, ctx);
    expect(r.structuredPatch).toBeDefined();
    expect(r.structuredPatch!.length).toBeGreaterThan(0);
  });

  // Write's overwrite guard must check freshness (contents), not only that the
  // path was once Read.
  it('rejects overwriting a file whose contents changed since it was read, even with the same mtime (mirrors Edit)', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'old\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const { atime, mtime } = fs.statSync(p);
    fs.writeFileSync(p, 'old but different\n');
    fs.utimesSync(p, atime, mtime);
    const r = await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, ctx);
    expect(r.isError).toBe(true);
    // Must name the mechanism, not just "changed" — the gate's invisibility is
    // what four round-8 models misdiagnosed.
    expect(r.text).toMatch(/changed on disk since you last Read or Wrote it/i);
    expect(r.text).toMatch(/contents no longer match/i);
    // The file on disk must be untouched by the rejected write.
    expect(fs.readFileSync(p, 'utf8')).toBe('old but different\n');
  });

  it('allows overwriting after a touch that changed no bytes', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'old\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(p, future, future);
    const r = await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('new\n');
  });

  it('allows overwriting when the read is still fresh (no intervening on-disk change)', async () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'old\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    const r = await WriteTool.execute({ file_path: 'a.txt', content: 'new\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, 'utf8')).toBe('new\n');
  });

  it('allows writing a brand-new file with no prior read (nothing to be stale about)', async () => {
    const r = await WriteTool.execute({ file_path: 'brand-new.txt', content: 'hi\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'brand-new.txt'), 'utf8')).toBe('hi\n');
  });

  it('editing a just-Written file still works (Write plants a fresh read-registry entry)', async () => {
    await WriteTool.execute({ file_path: 'w.txt', content: 'v1\n' }, ctx);
    const r = await EditTool.execute({ file_path: 'w.txt', old_string: 'v1', new_string: 'v2' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'w.txt'), 'utf8')).toBe('v2\n');
  });
});

// The read gate's state is invisible to a model, which then calls it broken, so
// its messages must explain it. The message content IS the behaviour here.
describe('the read gate explains itself', () => {
  it('the refusal names both tools that satisfy the gate, and says a shell view does not', async () => {
    fs.writeFileSync(path.join(dir, 'ungated.txt'), 'hello\n');
    const r = await EditTool.execute({ file_path: 'ungated.txt', old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Read or Written/);
    expect(r.text).toMatch(/cat.*grep|grep.*cat/);
    // The mechanism, not just the rule — this is what Opus 5 alone worked out.
    expect(r.text).toMatch(/records the file.s contents/);
  });

  it('a successful Write says out loud that it counts as a Read', async () => {
    const r = await WriteTool.execute({ file_path: 'fresh.txt', content: 'v1\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/counts as having Read it/);
  });

  it('both tools describe the same gate in the same terms', () => {
    for (const d of [EditTool.description, WriteTool.description]) {
      expect(d).toMatch(/Read or Written/);
      expect(d).toMatch(/record the file.s contents/);
    }
  });
});

describe('Bash', () => {
  it('echo round-trips through the shell', async () => {
    const r = await BashTool.execute({ command: 'echo hello-world' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('hello-world');
  });

  it('a non-zero exit is an error and reports the code', async () => {
    const r = await BashTool.execute({ command: 'exit 3' }, ctx);
    expect(r.isError).toBe(true);
    // The exit code lives only in the metadata line.
    expect(r.text).toContain('· exit 3]');
    expect(r.text).not.toContain('(exit code 3)');
  });

  it('Bash reports the TRUE output size, not the size of its retained buffer', async () => {
    // Past the accumulator ceiling: the reported total must be real, not the buffer length.
    const r = await BashTool.execute(
      { command: `node -e "process.stdout.write('z'.repeat(400000))"` },
      ctx,
    );
    // The count is JS string length, so the unit is 'chars', not bytes.
    expect(r.bounds?.unit).toBe('chars');
    expect(r.bounds?.total).toBe(400_000);
    // Never suggest piping through head/tail (it hides the exit code).
    expect(r.bounds?.moreHint).toMatch(/Read that file/);
    expect(r.bounds?.moreHint).not.toMatch(/head\/tail\/grep/);
    expect(r.text).not.toContain('204800');
  }, 30_000);

  // Multi-byte text: chars and UTF-8 bytes diverge; the label must match the count.
  it('labels a multi-byte-character run in the currency it actually counted (chars, not inflated bytes)', async () => {
    // U+4F60 ("you") is one UTF-16 code unit but three UTF-8 bytes: 60,000
    // repeats is 60,000 chars but 180,000 real bytes. Reporting either number
    // is defensible; reporting 60,000 while LABELING it "bytes" is not.
    const r = await BashTool.execute(
      { command: `node -e "process.stdout.write('\\u4f60'.repeat(60000))"` },
      ctx,
    );
    expect(r.bounds?.unit).toBe('chars');
    // A range: a character straddling a chunk boundary decodes to replacement
    // chars. It must be nowhere near the byte count (180,000).
    expect(r.bounds?.total).toBeGreaterThan(55_000);
    expect(r.bounds?.total).toBeLessThan(65_000);
    expect(r.text).toContain('chars output');
    expect(r.text).not.toContain('bytes output');
  }, 30_000);

  // `shown` and `total` must be measured at the same point (before ANSI strip),
  // so `shown` still includes the colour codes.
  it('measures shown and total in the same currency for coloured output that crosses the retention window', async () => {
    const r = await BashTool.execute(
      {
        command: `node -e "for(let i=0;i<3000;i++)process.stdout.write('\\u001b[32mline'+i+'\\u001b[39m\\n')"`,
      },
      ctx,
    );
    expect(r.bounds).toBeDefined();
    expect(r.bounds?.unit).toBe('chars');
    expect(r.bounds!.total as number).toBeGreaterThanOrEqual(r.bounds!.shown);
    // The ANSI-free body the model actually reads (metadata line split off).
    const visibleBody = r.text.split('\n[cwd:')[0];
    expect(r.text).not.toMatch(/\x1b\[/); // colour codes never reach the model
    // `shown` still counts the stripped-out escape sequences (same currency
    // as `total`), so it must exceed the length of what's actually visible —
    // the pre-fix bug was `shown === visibleBody.length` exactly.
    expect(r.bounds!.shown).toBeGreaterThan(visibleBody.length);
  }, 30_000);

  it('Bash declares no bounds for small output', async () => {
    const r = await BashTool.execute({ command: 'echo hi' }, ctx);
    expect(r.bounds).toBeUndefined();
  });

  // Above the pipeline's 30k cap Bash must declare its own bounds, not fall
  // through to the pipeline's notice with no hint.
  it('Bash declares bounds (not the bare pipeline notice) for output in the old 30k-71.5k dead zone', async () => {
    const r = await BashTool.execute(
      { command: `node -e "process.stdout.write('z'.repeat(50000))"` },
      ctx,
    );
    expect(r.bounds).toBeDefined();
    expect(r.bounds?.moreHint).toBeTruthy();
    expect(r.bounds?.moreHint?.length).toBeGreaterThan(0);
    // The bare no-bounds fallback string from composeNotice (truncate.ts) —
    // must NOT appear once Bash declares its own bounds for this size.
    expect(r.text).not.toContain('[output truncated: showing');
  }, 30_000);

  it('Bash always states the cwd and exit code', async () => {
    const r = await BashTool.execute({ command: 'echo hi' }, ctx);
    expect(r.text).toContain(`[cwd: ${dir} · exit 0]`);
  });

  it('Bash states a non-zero exit in the metadata line, not as a prefix', async () => {
    const r = await BashTool.execute({ command: 'exit 42' }, ctx);
    expect(r.text).toContain('· exit 42]');
    expect(r.text).not.toContain('(exit code 42)');
  });

  // No output must still read "(no output)", not a blank line plus metadata.
  it('a command that exits non-zero with no output gets a readable "(no output)" body, not a leading blank line', async () => {
    const r = await BashTool.execute({ command: 'exit 3' }, ctx);
    expect(r.text).toContain('(no output)');
    expect(r.text).not.toMatch(/^\n/);
    expect(r.text.startsWith('(no output)')).toBe(true);
  });

  it('Bash reports the tracked cwd after a cd, so the model never has to guess', async () => {
    fs.mkdirSync(path.join(dir, 'sub'));
    let tracked: string | undefined;
    const c: ToolContext = { ...makeCtx(dir), shellCwd: undefined, setShellCwd: (n) => { tracked = n; } };
    const r = await BashTool.execute({ command: 'cd sub' }, c);
    expect(tracked).toBe(path.join(dir, 'sub'));
    expect(r.text).toContain(`[cwd: ${path.join(dir, 'sub')} · exit 0]`);
  });

  it('Bash still reports the cwd when the command timed out', async () => {
    const r = await BashTool.execute({ command: 'sleep 5', timeout: 500 }, ctx);
    expect(r.text).toContain('Command timed out after 500ms.');
    expect(r.text).toContain('[cwd:');
  }, 15_000);

  it('Bash strips ANSI colour codes from output', async () => {
    const r = await BashTool.execute(
      { command: `node -e "process.stdout.write('\\u001b[32m✓\\u001b[39m passed')"` },
      ctx,
    );
    expect(r.text).toContain('✓ passed');
    expect(r.text).not.toContain('\x1b[');
  });

  it('Bash sets NO_COLOR so tools emit plain output in the first place', async () => {
    const r = await BashTool.execute({ command: 'echo "NO_COLOR=$NO_COLOR FORCE_COLOR=$FORCE_COLOR"' }, ctx);
    expect(r.text).toContain('NO_COLOR=1');
    expect(r.text).toContain('FORCE_COLOR=0');
  });

  it('ANSI stripping does not disturb the cwd sentinel', async () => {
    fs.mkdirSync(path.join(dir, 'coloured'));
    let tracked: string | undefined;
    const c: ToolContext = { ...makeCtx(dir), setShellCwd: (n) => { tracked = n; } };
    await BashTool.execute(
      { command: `node -e "process.stdout.write('\\u001b[31mred\\u001b[0m')" && cd coloured` },
      c,
    );
    expect(tracked).toBe(path.join(dir, 'coloured'));
  });

  it('times out and reports it', async () => {
    const r = await BashTool.execute({ command: 'node -e "setTimeout(()=>{},10000)"', timeout: 50 }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/timed out/i);
  });

  it('a spawn-level failure resolves a structured error that names the cwd', async () => {
    // A bad cwd makes spawn throw synchronously on POSIX, asynchronously on
    // Windows; both must name the cwd. A FILE as ctx.cwd reaches spawn.
    const fileCwd = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(fileCwd, 'x');
    const r = await BashTool.execute({ command: 'echo hi' }, makeCtx(fileCwd));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Failed to start shell/);
    expect(r.text).toContain(fileCwd); // named on BOTH the sync and async paths
  });

  // `cd` persists across calls, scoped to the workspace.
  describe('scoped cwd persistence', () => {
    function trackingCtx(root: string): ToolContext {
      const c = makeCtx(root);
      c.setShellCwd = (next) => {
        c.shellCwd = next;
      };
      return c;
    }

    // Mirrors withCwdProbe(): bare `pwd` in Git Bash prints /tmp/..., which fails
    // on Windows runners; `pwd -W` gives a real Win32 path.
    const PWD = 'pwd -W 2>/dev/null || pwd';

    // .native expands Windows 8.3 short names (RUNNER~1) to match `pwd -W`.
    // Compare paths through this, never raw realpathSync.
    const canon = (p: string) => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return fs.realpathSync(p);
      }
    };

    // Strips the trailing `[cwd: … · exit N]` metadata line.
    const cmdOutput = (text: string) => text.split('\n[cwd:')[0].trim();

    it('a cd carries to the next call and the sentinel never reaches the model', async () => {
      fs.mkdirSync(path.join(dir, 'sub'));
      const c = trackingCtx(dir);
      const first = await BashTool.execute({ command: 'cd sub && echo moved' }, c);
      expect(first.text).toContain('moved');
      expect(first.text).not.toContain('__YC_CWD__');
      const second = await BashTool.execute({ command: PWD }, c);
      // A cd into a workspace subdir must not trip the scope guard (Windows 8.3
      // roots). Checked explicitly: the assertions below expect the root, which
      // broken persistence also returns.
      expect(first.text).not.toMatch(/Shell cwd was reset/);
      expect(canon(cmdOutput(second.text))).toBe(canon(path.join(dir, 'sub')));
    });

    it('a cd outside the workspace is reverted WITH a notice (never silent)', async () => {
      const c = trackingCtx(dir);
      const r = await BashTool.execute({ command: `cd ${JSON.stringify(os.tmpdir())}` }, c);
      expect(r.text).toMatch(/Shell cwd was reset to/);
      const after = await BashTool.execute({ command: PWD }, c);
      expect(canon(cmdOutput(after.text))).toBe(canon(dir));
    });

    // The notice must LEAD, or a model reading top-down acts before seeing it.
    it('the reset notice comes before the command output, not after it', async () => {
      const c = trackingCtx(dir);
      const r = await BashTool.execute(
        { command: `cd ${JSON.stringify(os.tmpdir())} && echo MARKER_AFTER_THE_CD` },
        c,
      );
      const noticeAt = r.text.indexOf('Shell cwd was reset to');
      const outputAt = r.text.indexOf('MARKER_AFTER_THE_CD');
      expect(noticeAt).toBeGreaterThanOrEqual(0);
      expect(outputAt).toBeGreaterThanOrEqual(0);
      expect(noticeAt).toBeLessThan(outputAt);
    });

    it('the probe preserves the command exit code', async () => {
      const r = await BashTool.execute({ command: 'exit 3' }, trackingCtx(dir));
      expect(r.isError).toBe(true);
      expect(r.text).toContain('· exit 3]');
    });

    it('falls back to the root when the tracked dir was deleted', async () => {
      const gone = path.join(dir, 'gone');
      fs.mkdirSync(gone);
      const c = trackingCtx(dir);
      await BashTool.execute({ command: 'cd gone' }, c);
      fs.rmSync(gone, { recursive: true });
      const r = await BashTool.execute({ command: PWD }, c);
      expect(r.isError).toBeFalsy();
      expect(canon(cmdOutput(r.text))).toBe(canon(dir));
    });

    // A background writer after the sentinel must not concatenate onto the path.
    it('output arriving AFTER the sentinel is preserved and does not corrupt the cwd', async () => {
      fs.mkdirSync(path.join(dir, 'sub'));
      const c = trackingCtx(dir);
      const r = await BashTool.execute(
        { command: 'cd sub && { sleep 0.2; echo LATE-OUTPUT >&2; } &' },
        c,
      );
      expect(r.text).toContain('LATE-OUTPUT'); // not swallowed
      expect(r.text).not.toMatch(/Shell cwd was reset/); // no spurious notice
      expect(String(c.shellCwd ?? dir)).not.toContain('LATE-OUTPUT'); // path never corrupted
    });

    // The output cap must not drop the trailing sentinel and lose the cd.
    it('a cd survives a command that blows past the output cap', async () => {
      fs.mkdirSync(path.join(dir, 'sub'));
      const c = trackingCtx(dir);
      await BashTool.execute(
        { command: `cd sub && node -e "for(let i=0;i<3000;i++)console.log('X'.repeat(100))"` },
        c,
      );
      const after = await BashTool.execute({ command: PWD }, c);
      expect(canon(cmdOutput(after.text))).toBe(canon(path.join(dir, 'sub')));
    });

    // A dangling `&&` absorbs the probe line and reports a FAILED command as
    // success; malformed commands must skip the probe.
    it('a dangling && does not mask a failing command as success', async () => {
      const r = await BashTool.execute({ command: 'false &&' }, trackingCtx(dir));
      expect(r.isError).toBe(true);
    });

    it('a context without setShellCwd still works (stateless fallback)', async () => {
      const r = await BashTool.execute({ command: 'echo plain' }, makeCtx(dir));
      expect(cmdOutput(r.text)).toBe('plain');
    });
  });

  // cwd persists but env does not, silently: warn at the mistake and offer opt-in
  // `persistent_env`. Env stays ephemeral by default.
  describe('env-state warning + opt-in persistence (persistent_env)', () => {
    function envTrackingCtx(root: string): ToolContext {
      const c = makeCtx(root);
      c.setShellCwd = (next) => {
        c.shellCwd = next;
      };
      c.setShellEnv = (next) => {
        c.shellEnv = next;
      };
      return c;
    }

    it('warns when an exported var is never used in the same call', async () => {
      const r = await BashTool.execute({ command: 'export FOO=bar' }, ctx);
      expect(r.text).toContain('export FOO');
      expect(r.text).toMatch(/won't persist/);
    });

    it('does NOT warn when the exported var is consumed in the same call (correct usage, not a mistake)', async () => {
      const r = await BashTool.execute({ command: 'export FOO=bar && echo $FOO' }, ctx);
      expect(r.text).not.toMatch(/won't persist/);
    });

    it('does NOT warn when persistent_env is on for that call', async () => {
      const r = await BashTool.execute(
        { command: 'export FOO=bar', persistent_env: true },
        envTrackingCtx(dir),
      );
      expect(r.text).not.toMatch(/won't persist/);
    });

    it('warns on a bare `source` (the venv case) when nothing after it consumes the activation', async () => {
      // No real venv needed — the warning fires on the shape of the command
      // (a bare source/. as the last statement), not on venv-specific detection.
      fs.writeFileSync(path.join(dir, 'act.sh'), 'export ACTIVATED=1\n');
      const r = await BashTool.execute({ command: 'source act.sh' }, ctx);
      expect(r.text).toMatch(/won't persist/);
    });

    it('a persistent_env call carries an exported var to the NEXT call', async () => {
      const c = envTrackingCtx(dir);
      const first = await BashTool.execute(
        { command: 'export MY_TOKEN=abc123', persistent_env: true },
        c,
      );
      expect(first.isError).toBeFalsy();
      const second = await BashTool.execute({ command: 'echo "got:$MY_TOKEN"' }, c);
      expect(second.text).toContain('got:abc123');
    });

    it('a normal call (no persistent_env) does NOT carry an exported var to the next call — default behavior unchanged', async () => {
      const c = envTrackingCtx(dir);
      await BashTool.execute({ command: 'export MY_TOKEN=abc123' }, c);
      const second = await BashTool.execute({ command: 'echo "got:$MY_TOKEN"' }, c);
      expect(second.text).toContain('got:');
      expect(second.text).not.toContain('abc123');
    });

    it('cwd persistence is unaffected by env persistence running in the same call', async () => {
      fs.mkdirSync(path.join(dir, 'sub'));
      const c = envTrackingCtx(dir);
      await BashTool.execute(
        { command: 'cd sub && export MY_TOKEN=abc123', persistent_env: true },
        c,
      );
      const second = await BashTool.execute({ command: 'pwd -W 2>/dev/null || pwd' }, c);
      const secondOutput = second.text.split('\n[cwd:')[0].trim();
      expect(secondOutput.replace(/\\/g, '/')).toContain('/sub');
      expect(second.text).not.toMatch(/Shell cwd was reset/);
    });
  });

  it('an aborted signal kills the child', async () => {
    const ac = new AbortController();
    const actx = makeCtx(dir, ac.signal);
    const promise = BashTool.execute({ command: 'node -e "setTimeout(()=>{},10000)"' }, actx);
    setTimeout(() => ac.abort(), 100);
    const r = await promise;
    // Killed → non-zero/null exit surfaces as an error result, not a hang.
    expect(r.isError).toBe(true);
  });

  // PowerShell fallback: stateless, no wrapper, cwd = startCwd. Mocks are scoped
  // to this one test (vi.doMock + resetModules); a file-level vi.mock('fs') would
  // break every test that writes real fixtures.
  describe('on Windows without Git Bash (probe === false)', () => {
    const realPlatform = process.platform;
    afterEach(async () => {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      vi.doUnmock('fs');
      vi.doUnmock('which');
      vi.resetModules();
    });

    it('runs stateless: no cwd-probe wrapping, and the metadata line still reports the start directory', async () => {
      vi.doMock('fs', async (importActual) => {
        const actual = await importActual<typeof import('fs')>();
        return { ...actual, existsSync: () => false }; // no Git Bash anywhere on the machine
      });
      vi.doMock('which', () => ({ sync: () => null })); // git itself not on PATH either
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.resetModules();
      vi.spyOn(console, 'warn').mockImplementation(() => {}); // detectShell's fallback warning
      spawnSpy.mockClear();

      const winBash = await import('../src/main/harness/tools/bash');
      winBash.resetShellCache();
      expect(winBash.getShell().label).toBe('PowerShell'); // confirms the fallback actually engaged

      const r = await winBash.BashTool.execute({ command: 'echo hi' }, ctx);

      // The command must reach spawn() unwrapped: a bash-shaped wrapper is a
      // PowerShell syntax error.
      const call = spawnSpy.mock.calls.at(-1);
      expect(call?.[1]?.at(-1)).toBe('echo hi');

      // The metadata line names the run directory even if powershell fails to spawn.
      expect(r.text).toContain(`[cwd: ${dir} ·`);
    }, 30_000);
      // ^ The explicit timeout: on Windows runners this spawns a cold PowerShell.
  });

  // Small head+tail cap with a line-aware cut; the full output is spilled to disk
  // and the notice names the path.
  describe('output cap tightening', () => {
    const seqCmd = `node -e "for(let i=1;i<=20000;i++)console.log(i)"`;
    const visibleBody = (text: string) => text.split('\n[cwd:')[0];

    afterEach(() => {
      // Best-effort: don't leave spill files behind between test runs.
      try {
        // THIS run's spill dir only — never the shared parent, and never
        // another process's sibling (see TEST_SESSION_ID above).
        fs.rmSync(path.join(os.tmpdir(), 'youcoded-harness-bash-output', TEST_SESSION_ID), { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
      } catch {
        /* best-effort */
      }
    });

    it('caps the visible slice at roughly 4,000 chars, not the old ~28,000', async () => {
      const r = await BashTool.execute({ command: seqCmd }, ctx);
      // Generous margin over the 4,000-char target (marker + minor overhead),
      // but must be an order of magnitude below the old ~28,000-char body.
      expect(visibleBody(r.text).length).toBeLessThan(4_500);
    }, 30_000);

    it('keeps BOTH ends — the head+tail sandwich, not tail-only or head-only', async () => {
      const r = await BashTool.execute({ command: seqCmd }, ctx);
      const body = visibleBody(r.text);
      expect(body.startsWith('1\n')).toBe(true); // the very first line the command printed
      expect(body.trimEnd().endsWith('20000')).toBe(true); // the very last line
      expect(body).toContain('[...]'); // the elision marker sits between them
    }, 30_000);

    it('the cut is line-aware: no line at the boundary is corrupted mid-token', async () => {
      const r = await BashTool.execute({ command: seqCmd }, ctx);
      const body = visibleBody(r.text);
      for (const line of body.split('\n')) {
        if (line === '[...]' || line === '') continue;
        // A character-based cut (the old bug) would produce a truncated
        // numeral like '46' where '4621' should be — every surviving line
        // must be a clean, complete integer.
        expect(line).toMatch(/^\d+$/);
      }
    }, 30_000);

    it('spills the full output to disk on overflow and names the real path in the result', async () => {
      const r: any = await BashTool.execute({ command: seqCmd }, ctx);
      expect(r.truncated).toBe(true);
      expect(r.outputPath).toBeTruthy();
      expect(fs.existsSync(r.outputPath)).toBe(true);
      const spilled = fs.readFileSync(r.outputPath, 'utf8');
      // The elided middle (e.g. line 10000) is NOT in the visible slice but
      // MUST be present in the spill file — that's the whole point of spilling.
      expect(visibleBody(r.text)).not.toContain('\n10000\n');
      expect(spilled).toContain('10000');
      expect(spilled).toContain('1\n2\n3'); // head survives in the file too
      expect(r.text).toContain(r.outputPath); // the notice names the real path
    }, 30_000);

    it('does not spill and declares no bounds when output fits inline', async () => {
      const r: any = await BashTool.execute({ command: 'echo hi' }, ctx);
      expect(r.truncated).toBe(false);
      expect(r.outputPath).toBeUndefined();
      expect(r.bounds).toBeUndefined();
    });

    // Truncation trips on chars OR lines; the description must name both.
    it('the description names BOTH truncation triggers', () => {
      const d = BashTool.description;
      expect(d).toContain('4,000 chars');
      expect(d).toContain('100 lines');
    });

    it('a line-capped result reports the line dimension, not just chars', async () => {
      // 120 short lines: ~700 chars total, nowhere near the 4,000-char cap, so
      // LINES are the only reason this is truncated.
      const r = (await BashTool.execute(
        { command: `node -e "for(let i=1;i<=120;i++)console.log('L'+i)"` },
        ctx,
      )) as BashResult;
      expect(r.truncated).toBe(true);
      // Line count pinned exactly (no trailing-newline or sentinel overcount); the
      // char count is platform-sensitive.
      expect(r.text).toMatch(/\d+ chars \/ 120 lines output, showing \d+ chars \/ 100 lines/);
      // …and the elision hint must agree with it: 120 total - 100 shown.
      expect(r.bounds?.moreHint).toContain('20 lines elided');
    }, 30_000);

    it('a single-huge-line result stays in chars and never claims "0 lines shown"', async () => {
      // One 60,000-char line trips only the char cap; head/tail each take a
      // partial line, so a line count here would read as "showing 0 lines"
      // beside 4,000 visible chars.
      const r = (await BashTool.execute(
        { command: `node -e "process.stdout.write('x'.repeat(60000))"` },
        ctx,
      )) as BashResult;
      expect(r.truncated).toBe(true);
      expect(r.text).toContain('chars output, showing');
      expect(r.text).not.toMatch(/showing \d+ chars \/ 0 lines/);
    }, 30_000);

    it('the notice names the elided line count, the total, and a next action', async () => {
      const r = await BashTool.execute({ command: seqCmd }, ctx);
      expect(r.bounds?.moreHint).toMatch(/lines elided/);
      expect(r.bounds?.moreHint).toMatch(/head|tail|grep/);
      expect(r.text).toMatch(/lines elided/);
    }, 30_000);

    // ESM exports cannot be spied on, so doMock + resetModules, restored in finally.
    it('is honest when the spill write itself fails, instead of claiming a fake path', async () => {
      vi.doMock('fs', async (importActual) => {
        const actual = await importActual<typeof import('fs')>();
        return {
          ...actual,
          mkdirSync: () => {
            throw new Error('EACCES: permission denied (simulated)');
          },
        };
      });
      vi.resetModules();
      try {
        const failing = await import('../src/main/harness/tools/bash');
        const r: any = await failing.BashTool.execute({ command: seqCmd }, ctx);
        expect(r.outputPath).toBeUndefined();
        expect(r.text).toMatch(/could NOT be saved to disk/);
        expect(r.text).toContain('EACCES');
      } finally {
        vi.doUnmock('fs');
        vi.resetModules();
      }
    }, 30_000);
  });

  describe('timeout representation', () => {
    it('reports a sentinel exit code (124), a typed timedOut flag, and SIGKILL-aware prose', async () => {
      const r: any = await BashTool.execute({ command: 'sleep 5', timeout: 500 }, ctx);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('· exit 124]');
      expect(r.timedOut).toBe(true);
      expect(r.text).toMatch(/force-killed|SIGKILL/);
      expect(r.text).toMatch(/incomplete/);
    }, 15_000);

    it('a normal non-zero exit is NOT reported as timedOut', async () => {
      const r: any = await BashTool.execute({ command: 'exit 3' }, ctx);
      expect(r.timedOut).toBe(false);
      expect(r.text).toContain('· exit 3]');
    });
  });

  // Mirror of shellCwdMissHint: after an earlier `cd`, a relative path misses.
  // Narrow on purpose: non-zero exit, the coreutils "No such file or directory"
  // shape, and the file confirmed under the workspace root.
  describe('workspace-root miss hint (Qwen 3.8 Max asymmetry)', () => {
    it("names the workspace-root path when the shell has cd'd elsewhere and a command misses", async () => {
      fs.mkdirSync(path.join(dir, 'config'));
      fs.writeFileSync(path.join(dir, 'config', 'app.toml'), 'port = 1\n');
      const c = makeCtx(dir);
      c.setShellCwd = (next) => {
        c.shellCwd = next;
      };
      await BashTool.execute({ command: 'cd config' }, c);
      expect(c.shellCwd).toBe(path.join(dir, 'config'));
      const r = await BashTool.execute({ command: 'cat config/app.toml' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(path.join(dir, 'config', 'app.toml'));
      expect(r.text).toContain('workspace root');
    });

    it('adds no hint when the missing path does not exist under the workspace root either', async () => {
      fs.mkdirSync(path.join(dir, 'config'));
      const c = makeCtx(dir);
      c.setShellCwd = (next) => {
        c.shellCwd = next;
      };
      await BashTool.execute({ command: 'cd config' }, c);
      const r = await BashTool.execute({ command: 'cat config/ghost.toml' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain('workspace root');
    });

    it('adds no hint when the shell cwd is still the workspace root', async () => {
      const r = await BashTool.execute({ command: 'cat ghost.toml' }, ctx);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain('workspace root');
    });
  });
});

// `pwd` prints the physical path (macOS /var, symlinks, Windows 8.3), so the same
// directory can be spelled differently from ctx.cwd and must not read as a change.
describe('Bash cwd vocabulary', () => {
  let real: string;
  let link: string;

  beforeEach(() => {
    real = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-real-'));
    link = path.join(os.tmpdir(), `cwd-link-${process.pid}-${Math.random().toString(36).slice(2)}`);
    fs.symlinkSync(real, link);
    fs.mkdirSync(path.join(real, 'sub'));
  });

  afterEach(() => {
    try { fs.unlinkSync(link); } catch { /* best-effort */ }
    try { fs.rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort */ }
  });

  it('rebaseReportedCwd returns the ROOT spelling when the shell reports the resolved one', () => {
    expect(rebaseReportedCwd(link, real)).toBe(link);
  });

  it('rebaseReportedCwd keeps the root spelling for a subdirectory', () => {
    expect(rebaseReportedCwd(link, path.join(real, 'sub'))).toBe(path.join(link, 'sub'));
  });

  it('rebaseReportedCwd returns null for a path outside the root, so the scope guard still fires', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-outside-'));
    try {
      expect(rebaseReportedCwd(link, outside)).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });

  it('rebaseReportedCwd rejects a sibling directory whose name merely starts with the root name', () => {
    // `+ path.sep` in the containment check stops a sibling (/a/bc for root /a/b)
    // passing as inside the workspace.
    const sibling = real + 'c';
    let created = false;
    try {
      fs.mkdirSync(sibling);
      created = true;
      expect(rebaseReportedCwd(link, sibling)).toBeNull();
    } finally {
      if (created) {
        try {
          fs.rmSync(sibling, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
        } catch {
          /* best-effort */
        }
      }
    }
  });

  it('the metadata line names the workspace root the model was given, not the resolved one', async () => {
    const r = await BashTool.execute({ command: 'echo hi' }, makeCtx(link));
    expect(r.text).toContain(`[cwd: ${link} · exit 0]`);
    expect(r.text).not.toContain(real);
  });

  it('a cd inside a symlinked root tracks in the root spelling, and emits no reset notice', async () => {
    let tracked: string | undefined;
    const c: ToolContext = { ...makeCtx(link), shellCwd: undefined, setShellCwd: (n) => { tracked = n; } };
    const r = await BashTool.execute({ command: 'cd sub' }, c);
    expect(tracked).toBe(path.join(link, 'sub'));
    expect(r.text).not.toMatch(/Shell cwd was reset/);
  });

  it('a cd OUTSIDE a symlinked root is still reverted with a notice', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-outside-'));
    try {
      const c: ToolContext = { ...makeCtx(link), shellCwd: undefined, setShellCwd: () => {} };
      const r = await BashTool.execute({ command: `cd ${JSON.stringify(outside)}` }, c);
      expect(r.text).toMatch(/Shell cwd was reset to/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });
});

describe('Glob', () => {
  // Looked up one at a time, the date checks were 90% of a large search's time.
  it('looks up file dates together, and keeps walk order for files of the same date', async () => {
    const same = new Date(2020, 0, 1);
    for (let i = 0; i < 100; i++) {
      const p = path.join(dir, `f${String(i).padStart(3, '0')}.ts`);
      fs.writeFileSync(p, '');
      fs.utimesSync(p, same, same);
    }
    const real = fs.promises.stat.bind(fs.promises);
    let open = 0;
    let most = 0;
    const spy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike) => {
      most = Math.max(most, ++open);
      // Earlier files answer last, so order by arrival would be backwards.
      await new Promise((done) => setTimeout(done, String(p).endsWith('0.ts') ? 5 : 0));
      try { return await real(p); } finally { open--; }
    }) as typeof fs.promises.stat);
    try {
      const r = await GlobTool.execute({ pattern: '*.ts' }, ctx);
      const names = (r.text as string).split('\n');
      expect(names).toEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.ts')));
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(64);
    } finally { spy.mockRestore(); }
  });

  it('matches **/*.ts at top level AND in nested dirs, skipping node_modules', async () => {
    fs.writeFileSync(path.join(dir, 'top.ts'), '');
    fs.mkdirSync(path.join(dir, 'a/b'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a/b/deep.ts'), '');
    fs.mkdirSync(path.join(dir, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules/pkg/ignored.ts'), '');
    const r = await GlobTool.execute({ pattern: '**/*.ts' }, ctx);
    expect(r.text).toContain('top.ts');
    expect(r.text).toContain('a/b/deep.ts');
    expect(r.text).not.toContain('ignored.ts');
  });

  it('src/**/*.ts matches both shallow and deep files', async () => {
    fs.mkdirSync(path.join(dir, 'src/deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/f.ts'), '');
    fs.writeFileSync(path.join(dir, 'src/deep/g.ts'), '');
    const r = await GlobTool.execute({ pattern: 'src/**/*.ts' }, ctx);
    expect(r.text).toContain('src/f.ts');
    expect(r.text).toContain('src/deep/g.ts');
  });

  it('reports no matches with friendly text', async () => {
    const r = await GlobTool.execute({ pattern: '**/*.nomatch' }, ctx);
    expect(r.text).toBe('No files matched.');
  });

  it('says so when a pattern is too long to read, instead of answering that nothing matched', async () => {
    const r = await GlobTool.execute({ pattern: `*${'a'.repeat(5_000)}` }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('5001 characters');
  });

  // A bare "*.ts" must find nested files too, as models expect from Claude Code.
  describe('a pattern with no "/" searches every folder (G-8)', () => {
    it('bare *.ts finds nested files, like **/*.ts', async () => {
      fs.mkdirSync(path.join(dir, 'a/b'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'top.ts'), '');
      fs.writeFileSync(path.join(dir, 'a/b/deep.ts'), '');
      const r = await GlobTool.execute({ pattern: '*.ts' }, ctx);
      expect(r.text).toContain('top.ts');
      expect(r.text).toContain('a/b/deep.ts');
    });

    it('a pattern containing "/" is matched as written: src/*.ts does NOT recurse', async () => {
      fs.mkdirSync(path.join(dir, 'src/deep'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/f.ts'), '');
      fs.writeFileSync(path.join(dir, 'src/deep/g.ts'), '');
      const r = await GlobTool.execute({ pattern: 'src/*.ts' }, ctx);
      expect(r.text).toContain('src/f.ts');
      expect(r.text).not.toContain('src/deep/g.ts');
    });
  });

  // Ledger G-8, second half: hidden entries (".git/", ".cache/", dotfiles)
  // were the bulk of the walks that hit WALK_CEILING. They are now skipped
  // unless the pattern itself names a dot-leading segment.
  describe('hidden files and folders are skipped unless the pattern names them (G-8)', () => {
    it('**/*.ts skips a hidden folder and a hidden file by default', async () => {
      fs.mkdirSync(path.join(dir, '.cache/sub'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.cache/sub/cached.ts'), '');
      fs.writeFileSync(path.join(dir, '.hidden.ts'), '');
      fs.writeFileSync(path.join(dir, 'shown.ts'), '');
      const r = await GlobTool.execute({ pattern: '**/*.ts' }, ctx);
      expect(r.text).toContain('shown.ts');
      expect(r.text).not.toContain('cached.ts');
      expect(r.text).not.toContain('.hidden.ts');
    });

    it('.github/**/*.yml opts the named hidden folder back in (and no other)', async () => {
      fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.github/workflows/ci.yml'), '');
      fs.mkdirSync(path.join(dir, '.other'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.other/x.yml'), '');
      const r = await GlobTool.execute({ pattern: '.github/**/*.yml' }, ctx);
      expect(r.text).toContain('.github/workflows/ci.yml');
      expect(r.text).not.toContain('.other/x.yml');
    });

    it('**/.env* finds dotfiles at any depth inside visible folders', async () => {
      fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.env'), '');
      fs.writeFileSync(path.join(dir, 'app/.env.local'), '');
      fs.writeFileSync(path.join(dir, 'app/config.ts'), ''); // must NOT match
      // A hidden FOLDER the pattern does not name stays skipped even when it
      // holds a file the last segment would match.
      fs.mkdirSync(path.join(dir, '.cache'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.cache/.env'), '');
      const r = await GlobTool.execute({ pattern: '**/.env*' }, ctx);
      expect(r.text).toContain('.env');
      expect(r.text).toContain('app/.env.local');
      expect(r.text).not.toContain('config.ts');
      expect(r.text).not.toContain('.cache/.env');
    });

    it('the tool and the pattern parameter both say so', () => {
      // The no-slash rule is the surprising one — it belongs on the parameter
      // the model fills in, not only in the tool blurb.
      expect(shapeOf(GlobTool.inputSchema).pattern.description).toMatch(/no "\/"/);
      expect(GlobTool.description).toMatch(/no "\/"/);
      expect(GlobTool.description).toMatch(/hidden files and folders are skipped unless the pattern names them/i);
    });
  });

  // Braces must expand: escaped literally they give a false "No files matched.".
  it('expands non-nested brace alternation ({a,b,c}), matching ripgrep/Claude Code semantics', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), '');
    fs.writeFileSync(path.join(dir, 'b.kt'), '');
    fs.writeFileSync(path.join(dir, 'c.toml'), '');
    fs.writeFileSync(path.join(dir, 'd.json'), ''); // must NOT match
    const r = await GlobTool.execute({ pattern: '**/*.{ts,kt,toml}' }, ctx);
    expect(r.text).toContain('a.ts');
    expect(r.text).toContain('b.kt');
    expect(r.text).toContain('c.toml');
    expect(r.text).not.toContain('d.json');
  });

  // Nested braces are unsupported and must say so, not look like an empty result.
  it('rejects a nested brace group with a specific message instead of a misleading "No files matched."', async () => {
    fs.writeFileSync(path.join(dir, 'x.ts'), '');
    const r = await GlobTool.execute({ pattern: '**/*.{a,{b,c}}' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).not.toBe('No files matched.');
    expect(r.text).toMatch(/nested/i);
  });

  // Two SEPARATE non-nested groups in one pattern must not false-positive the
  // nested-brace detector (a naive "does the pattern contain more than one {"
  // check would wrongly reject this).
  it('does not flag two separate, non-nested brace groups as nested', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), '');
    fs.writeFileSync(path.join(dir, 'b.spec.ts'), '');
    const r = await GlobTool.execute({ pattern: '{a,b}*.{ts,tsx}' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('a.ts');
  });

  // A missing search root must be a named miss, not "No files matched.".
  describe('shell-cwd miss hint (Grok 4.5 / Qwen 3.8 Max asymmetry)', () => {
    it('a missing search root is now a named miss, not "No files matched."', async () => {
      const r = await GlobTool.execute({ pattern: '*.ts', path: 'ghost-dir' }, ctx);
      expect(r.isError).toBe(true);
      expect(r.text).not.toBe('No files matched.');
      expect(r.text).toContain('does not exist');
    });

    it('names the path when the search root exists relative to the persisted shell cwd', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const target = path.join(shellCwd, 'inner');
      fs.mkdirSync(target);
      const c: ToolContext = { ...ctx, shellCwd };
      const r = await GlobTool.execute({ pattern: '*.ts', path: 'inner' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(target);
      expect(r.text).toContain(shellCwd);
    });

    it('adds no hint when the directory exists nowhere', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const c: ToolContext = { ...ctx, shellCwd };
      const r = await GlobTool.execute({ pattern: '*.ts', path: 'ghost-dir' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });

    it('adds no hint when the shell cwd equals the workspace root', async () => {
      const c: ToolContext = { ...ctx, shellCwd: dir };
      const r = await GlobTool.execute({ pattern: '*.ts', path: 'ghost-dir' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });

    it('still reports the friendly "No files matched." for a real, empty directory', async () => {
      const emptyDir = path.join(dir, 'empty');
      fs.mkdirSync(emptyDir);
      const r = await GlobTool.execute({ pattern: '*.nomatch', path: 'empty' }, ctx);
      expect(r.text).toBe('No files matched.');
      expect(r.isError).toBeFalsy();
    });
  });
});

describe('Grep', () => {
  it('content mode returns line numbers', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'nope\nfindme here\nnope\n');
    const r = await GrepTool.execute({ pattern: 'findme', output_mode: 'content' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/2:.*findme/);
  });

  it('no matches returns friendly text, not an error', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'nothing to see\n');
    const r = await GrepTool.execute({ pattern: 'zzzznotpresent', output_mode: 'content' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe('No matches found.');
  });

  it('an aborted search surfaces a cancellation error, not partial success', async () => {
    // Give rg a big tree so it is still running when we abort.
    for (let i = 0; i < 200; i++) {
      fs.writeFileSync(path.join(dir, `f${i}.txt`), Array.from({ length: 500 }, () => 'needle line here').join('\n'));
    }
    const ac = new AbortController();
    const actx = makeCtx(dir, ac.signal);
    const promise = GrepTool.execute({ pattern: 'needle', output_mode: 'content' }, actx);
    ac.abort();
    const r = await promise;
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Canceled: the user interrupted this search/);
  });

  it('spawns rg with an explicit cwd of ctx.cwd (never inherits ambient cwd)', async () => {
    // rg must get `cwd: ctx.cwd`: the packaged app's ambient cwd is unusable.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'findme here\n');
    spawnSpy.mockClear();
    const r = await GrepTool.execute({ pattern: 'findme', output_mode: 'content' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/findme/);
    // Find the spawn invocation that ran ripgrep and inspect its options arg.
    const rgCall = spawnSpy.mock.calls.find(
      (c) => Array.isArray(c[1]) && c[1].includes('findme'),
    );
    expect(rgCall, 'expected a spawn call running ripgrep for the search').toBeTruthy();
    const opts = rgCall![2] as { cwd?: string };
    expect(opts?.cwd, 'rg must be spawned with an explicit cwd (ctx.cwd), not inherit ambient cwd').toBe(ctx.cwd);
  });

  it('resolveRgPath rewrites an inside-asar rgPath to the unpacked binary', () => {
    // In the packaged app rgPath resolves inside app.asar (a file), so spawn throws
    // ENOTDIR; rewrite to app.asar.unpacked. The fixture exists for existsSync.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rgpath-'));
    const asarPath = path.join(root, 'app.asar', 'node_modules', '@vscode', 'ripgrep-linux-x64', 'bin', 'rg');
    const unpackedPath = path.join(root, 'app.asar.unpacked', 'node_modules', '@vscode', 'ripgrep-linux-x64', 'bin', 'rg');
    fs.mkdirSync(path.dirname(unpackedPath), { recursive: true });
    fs.writeFileSync(unpackedPath, '#!/bin/sh\n');
    try {
      expect(resolveRgPath(asarPath)).toBe(unpackedPath);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
    // Already-unpacked input is returned unchanged (no app.asar.unpacked.unpacked):
    // the (?!\.unpacked) lookahead must not match. With no unpacked file on disk
    // the guard falls through to returning the input, so this doubles as the pin.
    const rootW = fs.mkdtempSync(path.join(os.tmpdir(), 'rgpath-w-'));
    try {
      const already = path.join(rootW, 'app.asar.unpacked', 'node_modules', '@vscode', 'ripgrep-linux-x64', 'bin', 'rg');
      expect(resolveRgPath(already)).toBe(already);
    } finally {
      fs.rmSync(rootW, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });

  it('resolveRgPath falls back to the bundled path when no unpacked copy exists', () => {
    // Dev checkout: no asar at all → returned unchanged.
    const devPath = '/home/dev/youcoded/desktop/node_modules/@vscode/ripgrep-linux-x64/bin/rg';
    expect(resolveRgPath(devPath)).toBe(devPath);
    // Packaged-style path but the unpacked binary is ABSENT → keep the bundled
    // path (spawn will error, but with the real path surfaced, not a silent
    // rewrite). Uses a tmp dir so it can't collide with a real install.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rgpath-m-'));
    try {
      const missing = path.join(root, 'app.asar', 'node_modules', '@vscode', 'ripgrep-linux-x64', 'bin', 'rg');
      expect(resolveRgPath(missing)).toBe(missing);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });

  it('a synchronous spawn throw resolves an error result (never escapes to defineTool)', async () => {
    // spawn() throws SYNCHRONOUSLY on a non-directory cwd (the 'error' handler
    // cannot catch it); the error must name the cwd.
    const fileCwd = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(fileCwd, 'x');
    const r = await GrepTool.execute({ pattern: 'findme', output_mode: 'content' }, makeCtx(fileCwd));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/could not start ripgrep/);
    expect(r.text).toContain(fileCwd); // the offending path is surfaced, not hidden
  });

  // Count mode must not pass rg `--max-count`, or the true total is never computed.
  it('count mode reports the true exhaustive total, not the 500-per-file cap', async () => {
    const lines = Array.from({ length: 2_400 }, (_, i) => `export const value${i} = ${i};`);
    fs.writeFileSync(path.join(dir, 'big.ts'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'export const value', output_mode: 'count' }, ctx);
    expect(r.text).toContain('2400');
    expect(r.text).not.toContain(':500');
  });

  // A single-file `path` makes rg omit the filename column; the cap note must still fire.
  it('the cap-hit disclosure note fires for content mode even when path names a single file', async () => {
    const lines = Array.from({ length: 600 }, (_, i) => `MATCH line ${i}`);
    fs.writeFileSync(path.join(dir, 'single.ts'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', path: 'single.ts', output_mode: 'content' }, ctx);
    expect(r.text).toContain('Note:');
    expect(r.text).toContain('single.ts');
  });

  // -A/-B/-C use Claude Code's exact parameter names.
  it('context lines: -C adds symmetric context around a match', async () => {
    const lines = ['one', 'two', 'MATCH', 'four', 'five'];
    fs.writeFileSync(path.join(dir, 'ctx.txt'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', output_mode: 'content', '-C': 1 }, ctx);
    expect(r.text).toContain('two');
    expect(r.text).toContain('MATCH');
    expect(r.text).toContain('four');
    expect(r.text).not.toContain('one');
    expect(r.text).not.toContain('five');
  });

  it('context lines: -A and -B are independently honored', async () => {
    const lines = ['one', 'two', 'MATCH', 'four', 'five'];
    fs.writeFileSync(path.join(dir, 'ctx2.txt'), lines.join('\n') + '\n');
    const r = await GrepTool.execute({ pattern: 'MATCH', output_mode: 'content', '-A': 2, '-B': 0 }, ctx);
    expect(r.text).toContain('four');
    expect(r.text).toContain('five');
    expect(r.text).not.toContain('two');
  });

  // Also name the other root, only when the file is confirmed there.
  describe('shell-cwd miss hint (Grok 4.5 / Qwen 3.8 Max asymmetry)', () => {
    it('names the path when the search target exists relative to the persisted shell cwd', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const target = path.join(shellCwd, 'app.toml');
      fs.writeFileSync(target, 'port = 1\n');
      const c: ToolContext = { ...ctx, shellCwd };
      const r = await GrepTool.execute({ pattern: 'port', path: 'app.toml' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(target);
      expect(r.text).toContain(shellCwd);
    });

    it('adds no hint when the search target exists nowhere', async () => {
      const shellCwd = path.join(dir, 'sub');
      fs.mkdirSync(shellCwd);
      const c: ToolContext = { ...ctx, shellCwd };
      const r = await GrepTool.execute({ pattern: 'port', path: 'ghost.toml' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });

    it('adds no hint when the shell cwd equals the workspace root', async () => {
      const c: ToolContext = { ...ctx, shellCwd: dir };
      const r = await GrepTool.execute({ pattern: 'port', path: 'ghost.toml' }, c);
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain("It exists relative to the shell's current directory");
    });
  });
});

// `path` means the same in Grep and Glob, so both are described with one string.
// Each flag test checks both the rg argument and the result, so a typo cannot
// pass on the spy alone.
describe('Grep flags (G-7): ignore_case, literal, type, multiline', () => {
  function rgArgsFor(pattern: string): string[] {
    const call = spawnSpy.mock.calls.find((c) => Array.isArray(c[1]) && c[1].includes(pattern));
    expect(call, 'expected a spawn call running ripgrep for the search').toBeTruthy();
    return call![1] as string[];
  }

  it('without ignore_case the search is case-sensitive; with it, -i is passed and case is ignored', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'FindMe here\n');
    const strict = await GrepTool.execute({ pattern: 'findme', output_mode: 'content' }, ctx);
    expect(strict.text).toBe('No matches found.');
    spawnSpy.mockClear();
    const loose = await GrepTool.execute({ pattern: 'findme', output_mode: 'content', ignore_case: true }, ctx);
    expect(loose.text).toMatch(/1:FindMe here/);
    expect(rgArgsFor('findme')).toContain('-i');
  });

  it('literal: true passes -F so regex metacharacters match themselves', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'call foo.bar(x)\ncall fooXbar(x)\n');
    spawnSpy.mockClear();
    const r = await GrepTool.execute({ pattern: 'foo.bar(', output_mode: 'content', literal: true }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/1:call foo\.bar\(x\)/);
    expect(r.text).not.toMatch(/fooXbar/);           // the "." was literal, not "any char"
    expect(rgArgsFor('foo.bar(')).toContain('-F');
  });

  it('type: "ts" passes --type and searches only that file type', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'needle\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'needle\n');
    spawnSpy.mockClear();
    const r = await GrepTool.execute({ pattern: 'needle', type: 'ts' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('a.ts');
    expect(r.text).not.toContain('b.txt');
    expect(rgArgsFor('needle')).toContain('--type=ts');   // one token, so a value can never read as a flag
  });

  it('an unknown type surfaces ripgrep\'s own error verbatim plus how to fix it', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'needle\n');
    const r = await GrepTool.execute({ pattern: 'needle', type: 'notatype' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('unrecognized file type: notatype');   // rg's words, not a guess
    expect(r.text).toMatch(/glob/);                                  // and the way out
  });

  it('multiline: true passes -U --multiline-dotall so a pattern can span lines', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'start\nmiddle\nend\n');
    const single = await GrepTool.execute({ pattern: 'start.*end', output_mode: 'content' }, ctx);
    expect(single.text).toBe('No matches found.');
    spawnSpy.mockClear();
    const multi = await GrepTool.execute({ pattern: 'start.*end', output_mode: 'content', multiline: true }, ctx);
    expect(multi.isError).toBeFalsy();
    expect(multi.text).toMatch(/start/);
    const args = rgArgsFor('start.*end');
    expect(args).toContain('-U');
    expect(args).toContain('--multiline-dotall');
  });

  it('none of the flags is passed when the parameters are omitted (default behaviour unchanged)', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'plain\n');
    spawnSpy.mockClear();
    await GrepTool.execute({ pattern: 'plain' }, ctx);
    const args = rgArgsFor('plain');
    for (const flag of ['-i', '-F', '-U', '--multiline-dotall']) expect(args).not.toContain(flag);
    expect(args.some((a) => a.startsWith('--type='))).toBe(false);
  });

  it('the permission subject is still the search path, untouched by the new flags', () => {
    expect(GrepTool.permissionSubject({ pattern: 'x', ignore_case: true, literal: true, type: 'ts', multiline: true } as any)).toBe('.');
    expect(GrepTool.permissionSubject({ pattern: 'x', path: 'src', ignore_case: true } as any)).toBe('src');
  });
});

describe('Grep/Glob schema descriptions', () => {
  it('path means the same thing on both tools and both schemas say so, in the same words', () => {
    const grepPath = shapeOf(GrepTool.inputSchema).path;
    const globPath = shapeOf(GlobTool.inputSchema).path;
    expect(grepPath.description).toBeTruthy();
    expect(globPath.description).toBeTruthy();
    expect(grepPath.description).toBe(globPath.description);
  });

  it('every Grep parameter has a description', () => {
    const shape = shapeOf(GrepTool.inputSchema);
    for (const key of Object.keys(shape)) {
      expect((shape as any)[key].description, key).toBeTruthy();
    }
  });

  it('every Glob parameter has a description', () => {
    const shape = shapeOf(GlobTool.inputSchema);
    for (const key of Object.keys(shape)) {
      expect((shape as any)[key].description, key).toBeTruthy();
    }
  });
});

// Unit coverage of the two guards.ts hint primitives' boundary conditions.
describe('shellCwdMissHint / workspaceRootMissHint (path-resolution asymmetry hint)', () => {
  it('shellCwdMissHint names the path when it is confirmed to exist under the shell cwd', () => {
    const shellCwd = path.join(dir, 'sub');
    fs.mkdirSync(shellCwd);
    const target = path.join(shellCwd, 'note.txt');
    fs.writeFileSync(target, '');
    const hint = shellCwdMissHint('note.txt', { cwd: dir, shellCwd }, (p) => fs.existsSync(p));
    expect(hint).toContain(target);
    expect(hint).toContain(shellCwd);
  });

  it('shellCwdMissHint returns nothing when the alternative does not exist either', () => {
    const shellCwd = path.join(dir, 'sub');
    fs.mkdirSync(shellCwd);
    expect(shellCwdMissHint('ghost.txt', { cwd: dir, shellCwd }, (p) => fs.existsSync(p))).toBe('');
  });

  it('shellCwdMissHint returns nothing for an absolute path, even if exists() would say yes', () => {
    // exists() is a constant `true` here specifically to prove the guard
    // fires on path.isAbsolute() BEFORE ever asking the disk -- an absolute
    // path does not depend on either cwd, so there is nothing to explain.
    const shellCwd = path.join(dir, 'sub');
    fs.mkdirSync(shellCwd);
    const absGhost = path.join(dir, 'ghost-abs.txt');
    expect(shellCwdMissHint(absGhost, { cwd: dir, shellCwd }, () => true)).toBe('');
  });

  it('shellCwdMissHint returns nothing when the shell cwd IS the workspace root', () => {
    // exists() always true -- the equal-roots short circuit must fire before
    // exists() is ever consulted, not because nothing happens to exist.
    expect(shellCwdMissHint('note.txt', { cwd: dir, shellCwd: dir }, () => true)).toBe('');
  });

  it('shellCwdMissHint returns nothing when there is no persisted shell cwd', () => {
    expect(shellCwdMissHint('note.txt', { cwd: dir }, () => true)).toBe('');
  });

  it('workspaceRootMissHint is the mirror image: names the path when confirmed under the workspace root', () => {
    const shellCwd = path.join(dir, 'sub');
    fs.mkdirSync(shellCwd);
    const target = path.join(dir, 'app.toml');
    fs.writeFileSync(target, '');
    const hint = workspaceRootMissHint('app.toml', shellCwd, { cwd: dir }, (p) => fs.existsSync(p));
    expect(hint).toContain(target);
    expect(hint).toContain(dir);
  });

  it('workspaceRootMissHint returns nothing when the failed cwd already IS the workspace root', () => {
    expect(workspaceRootMissHint('app.toml', dir, { cwd: dir }, () => true)).toBe('');
  });
});

describe('TodoWrite', () => {
  it('replaces the list in ctx', async () => {
    ctx.todos.push({ content: 'stale', status: 'pending', activeForm: 'Staling' });
    const r = await TodoWriteTool.execute(
      {
        todos: [
          { content: 'One', status: 'completed', activeForm: 'Doing one' },
          { content: 'Two', status: 'in_progress', activeForm: 'Doing two' },
        ],
      },
      ctx,
    );
    expect(ctx.todos.length).toBe(2);
    expect(ctx.todos[0].content).toBe('One');
    expect(r.text).toContain('2 items, 1 completed');
  });
});

// A search (e.g. in a network-mounted drive) has a deadline that ends the SEARCH
// with an actionable error, never the turn.
describe('search deadline (Grep and Glob)', () => {
  it('Grep and Glob both declare the shared search deadline', () => {
    expect((GrepTool as any).caps?.timeoutMs).toBe(SEARCH_TIMEOUT_MS);
    expect((GlobTool as any).caps?.timeoutMs).toBe(SEARCH_TIMEOUT_MS);
  });

  it('a tool that never finishes ends with a timed-out error, and the turn signal is not aborted', async () => {
    let toolSignal: AbortSignal | undefined;
    const stuck = defineTool<Record<string, never>>({
      name: 'Stuck',
      description: 'never resolves',
      inputSchema: undefined as any,
      caps: { maxChars: 1000, timeoutMs: 20 },
      permissionSubject: () => undefined,
      execute(_a, c) {
        toolSignal = c.signal;
        return new Promise(() => {});
      },
    });
    const turn = new AbortController();
    const r = await stuck.execute({}, makeCtx(dir, turn.signal));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Stuck timed out after/);
    expect(toolSignal?.aborted).toBe(true); // the tool's own kill wiring fires
    expect(turn.signal.aborted).toBe(false); // the conversation keeps going
  });

  it('a tool with no declared deadline is never given one, even by the test override', async () => {
    const plain = defineTool<Record<string, never>>({
      name: 'Plain',
      description: 'resolves late',
      inputSchema: undefined as any,
      permissionSubject: () => undefined,
      execute: () => new Promise((res) => setTimeout(() => res({ text: 'late' }), 30)),
    });
    const r = await plain.execute({}, { ...makeCtx(dir), toolTimeoutMs: 1 });
    expect(r.text).toBe('late');
  });

  it('a user interrupt still reaches a tool that has a deadline', async () => {
    const waits = defineTool<Record<string, never>>({
      name: 'Waits',
      description: 'ends on abort',
      inputSchema: undefined as any,
      caps: { maxChars: 1000, timeoutMs: 60_000 },
      permissionSubject: () => undefined,
      execute: (_a, c) => new Promise((res) => {
        c.signal.addEventListener('abort', () => res({ text: 'stopped', isError: true }), { once: true });
      }),
    });
    const turn = new AbortController();
    const pending = waits.execute({}, makeCtx(dir, turn.signal));
    turn.abort();
    expect((await pending).text).toBe('stopped');
  });

  // POSIX-only: a FIFO nobody writes to makes ripgrep block on its read
  // forever — a deterministic stand-in for a hung network mount.
  it.skipIf(process.platform === 'win32')('a real Grep stuck on an unreadable file is stopped at the deadline', async () => {
    childProcess.execFileSync('mkfifo', [path.join(dir, 'stuck-pipe')]);
    const turn = new AbortController();
    const r = await GrepTool.execute({ pattern: 'x', path: 'stuck-pipe' }, { ...makeCtx(dir, turn.signal), toolTimeoutMs: 200 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Grep timed out after/);
    expect(turn.signal.aborted).toBe(false);
  });
});
