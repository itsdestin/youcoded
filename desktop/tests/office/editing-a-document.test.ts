import { existsSync, promises as fsNode } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// WHY mocked: the real watcher module pulls in chokidar and the artifact store; these tests only need
// to know a save told it "this write was ours".
vi.mock('../../src/main/artifacts/project-watcher', () => ({ noteOwnWrite: vi.fn() }));
// WHY: lets a test read exactly what would reach desktop.log.
vi.mock('../../src/main/logger', () => ({ log: vi.fn() }));

import { noteOwnWrite } from '../../src/main/artifacts/project-watcher';
import { log } from '../../src/main/logger';
import { awaitIdle, awaitSaveDirSweeps, CLOSE_DRAIN_MS, createOfficeCommands, drainSession, OFFICE_COMMANDS, saveDirPrefix } from '../../src/main/office/office-commands';
import { convert, FORMAT, X2T_TIMEOUT_MS, X2tError } from '../../src/main/office/x2t';
import { createSessions, type OfficeSession } from '../../src/main/office/office-sessions';
import { OFFICE_MAX_BYTES } from '../../src/shared/office-types';
import { ADDON_ROOT as ROOT, b64, deferred, echoDoc, failure, fakeDoc, HAS_ADDON, LEDGER, MEMO, NOTICE, PAGES, PICTURE, X2T_WARMUP_BUDGET_MS, ZIP_HEAD } from '../helpers/office-engine';

const HOUR_MS = 60 * 60 * 1000;
// Root can read and write anything, and Windows has no POSIX modes: permission tests need neither.
const CAN_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0;

type Run = ReturnType<typeof createOfficeCommands>;
let dir: string;
let sessions: ReturnType<typeof createSessions>;

async function sessionFor(src = MEMO, rel = 'docs/file.docx', among = sessions): Promise<OfficeSession> {
  const file = path.join(dir, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await copyFile(src, file);
  return among.open(file, 1);
}
const runner = (extra: Partial<Parameters<typeof createOfficeCommands>[0]> = {}, among = sessions) =>
  createOfficeCommands({ root: ROOT, sessions: among, ...extra });
/** The editor hands over its edited copy (what every save and copy then translates). */
const typed = (run: Run, s: OfficeSession, text = 'bin') => run(s.token, 'write_editor_bin', { data: b64(text) });
const save = (run: Run, s: OfficeSession) => run(s.token, 'save_file', {});
const filesBeside = (file: string) => readdir(path.dirname(file));
const head = async (file: string) => (await readFile(file)).subarray(0, 4).toString('latin1');
/** What the document's temp folder can see, via the real converter (plain text of a saved file). */
async function textOf(file: string): Promise<string> {
  const out = path.join(dir, `read-${Math.random().toString(36).slice(2)}.txt`);
  await mkdir(path.join(dir, 'jobs'), { recursive: true });
  await convert(ROOT, file, out, FORMAT.txt, path.join(dir, 'jobs'));
  return (await readFile(out)).toString('utf8');
}
/** A hidden folder like the one a crashed save leaves beside `file`. */
async function leftover(file: string, ageMs: number, tag = Math.random().toString(36).slice(2, 8)) {
  const d = path.join(path.dirname(file), `${saveDirPrefix(path.basename(file))}${tag}`);
  await mkdir(d, { recursive: true });
  await writeFile(path.join(d, path.basename(file)), 'document content');
  const when = new Date(Date.now() - ageMs);
  await utimes(d, when, when);
  return d;
}
/** What the app says when a command arrives after quit started (a fresh module: the switch is module state). */
async function closingMessage() {
  vi.resetModules();
  const m = await import('../../src/main/office/office-commands');
  const s = await sessionFor(MEMO, `closing-${Math.random().toString(36).slice(2)}/closing.docx`);
  m.stopOfficeCommands();
  return failure(m.createOfficeCommands({ root: ROOT, sessions, convert: fakeDoc })(s.token, 'get_system_fonts', {}));
}
/** A document opened through sessions that drain its saves on close, as the app does. */
async function closableDoc(capMs?: number, rel = 'docs/close.docx') {
  const closable = createSessions(path.join(dir, 'closable'), { drain: (x) => drainSession(x, capMs) });
  const s = await sessionFor(MEMO, rel, closable);
  return { closable, s };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'editing-a-document-'));
  sessions = createSessions(path.join(dir, 'base'));
  vi.mocked(noteOwnWrite).mockClear();
  vi.mocked(log).mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('what the editor may ask for', () => {
  it('answers only its own commands, tells it just the file name, and keeps nothing of its change log', async () => {
    // The exact list is the contract with the editor bridge: a command added or dropped is a decision.
    expect([...OFFICE_COMMANDS].sort()).toEqual(
      [
        'js_log', 'get_current_path', 'set_window_title', 'set_document_modified', 'recent_files_state',
        'set_recent_files_enabled', 'clear_recent_files', 'get_system_fonts', 'list_user_dictionaries', 'recovery_begin',
        'recovery_end', 'recovery_mark_saved', 'recovery_candidates', 'recovery_load', 'recovery_discard', 'open_file',
        'write_editor_bin', 'save_file', 'save_changes', 'convert_for_insert', 'force_close', 'open_dialog',
        'save_dialog', 'save_file_as', 'print_document', 'recovery_accept_held', 'recovery_discard_held', 'save_editor_settings',
      ].sort(),
    );
    const s = await sessionFor(MEMO, 'docs/Quarterly memo.docx');
    const original = await readFile(s.path);
    const never = vi.fn(async () => { throw new Error('must not translate'); });
    const run = runner({ convert: never });
    await expect(run(s.token, 'rm_rf', {})).rejects.toThrow();
    await expect(run('0'.repeat(32), 'get_system_fonts', {})).rejects.toThrow();
    expect(await run(s.token, 'get_current_path', {})).toBe('Quarterly memo.docx');
    expect(await run(s.token, 'get_system_fonts', {})).toBe('');
    expect(await run(s.token, 'recent_files_state', {})).toEqual({ enabled: false, files: [] });
    expect(await run(s.token, 'set_document_modified', { modified: true })).toBeNull();
    // The recovery change log is acknowledged: no translation, the file is not touched.
    expect(await run(s.token, 'save_changes', { changes: ['x'], deleteIndex: 3, count: 1 })).toBe('ok');
    expect(never).not.toHaveBeenCalled();
    expect(await readFile(s.path)).toEqual(original);
  });

  it('opens a 0-byte Office file as a blank document of its type', async () => {
    const empty = path.join(dir, 'empty.xlsx');
    await writeFile(empty, '');
    const s = await sessions.open(empty, 1);
    const from: string[] = [];
    const run = runner({ convert: (async (_root: string, input: string, out: string) => { from.push(input); await writeFile(out, 'BIN'); }) as never });
    await run(s.token, 'open_file', {});
    expect(from).toEqual([path.join(ROOT, 'templates', 'blank.xlsx')]);
  });

  // WHY: the editor's log text can contain the person's document words, and desktop.log goes into bug reports.
  it('never writes the editor text to the app log, only safe facts about the fault', async () => {
    const s = await sessionFor();
    const run = runner();
    const logged = async (msg: string) => {
      vi.mocked(log).mockClear();
      await run(s.token, 'js_log', { msg });
      return JSON.stringify(vi.mocked(log).mock.calls);
    };
    const withSecret = await logged('TypeError: failed to read Maria Salary 85,000 confidential\n at f (office://abc/web/sdk-all.js:12:34)');
    expect(withSecret).not.toMatch(/Maria|85,000/);
    expect(withSecret).toContain('TypeError');
    expect(withSecret).toContain('sdk-all.js:12:34');
    // A document word shaped like a script position is dropped; only the editor's own scripts are kept.
    const lookalike = await logged('Error: Maria-Salary-85000.js:1:2 and (office://abc/web/sdk-all.js:5:6)');
    expect(lookalike).not.toMatch(/Maria|85000/);
    expect(lookalike).toContain('sdk-all.js:5:6');
    // Only the start of a huge message is scanned, but its real length is reported.
    const huge = `Error ${'x'.repeat(5000)} TypeError at sdk-all.js:1:2${'y'.repeat(1_000_000)}`;
    const big = await logged(huge);
    expect(big).toContain(`"length":${huge.length}`);
    expect(big).not.toMatch(/TypeError|sdk-all\.js:1:2/);
  });

  it('refuses an oversized editor file before decoding it', async () => {
    const s = await sessionFor();
    const run = runner({ editorBinMaxBytes: 10 });
    const from = vi.spyOn(Buffer, 'from');
    await expect(run(s.token, 'write_editor_bin', { data: 'A'.repeat(16) })).rejects.toThrow();
    // Nothing may decode the payload (logging a refusal may use Buffer.from on its own text).
    expect(from.mock.calls.filter((c) => (c as unknown[])[1] === 'base64')).toEqual([]);
  });

  it('accepts the editor file as raw bytes (Uint8Array or ArrayBuffer), same as base64 text', async () => {
    const s = await sessionFor();
    const run = runner();
    const payload = Buffer.from('raw bytes \u0000\u00ff of a document');
    const big = new Uint8Array(payload.length + 8); big.set(payload, 4);
    await run(s.token, 'write_editor_bin', { data: big.subarray(4, 4 + payload.length) });
    expect(await readFile(path.join(s.temp, 'Editor.bin'))).toEqual(payload);
    await run(s.token, 'write_editor_bin', { data: payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.length) });
    expect(await readFile(path.join(s.temp, 'Editor.bin'))).toEqual(payload);
  });

  it('refuses an oversized editor file sent as bytes, and anything that is neither text nor bytes', async () => {
    const s = await sessionFor();
    const run = runner({ editorBinMaxBytes: 10 });
    const textRefusal = await failure(run(s.token, 'write_editor_bin', { data: 'A'.repeat(16) }));
    expect(await failure(run(s.token, 'write_editor_bin', { data: new Uint8Array(11) }))).toBe(textRefusal);
    expect(await failure(run(s.token, 'write_editor_bin', { data: new ArrayBuffer(11) }))).toBe(textRefusal);
    await expect(run(s.token, 'write_editor_bin', { data: { length: 3 } })).rejects.toThrow();
    await expect(run(s.token, 'write_editor_bin', { data: 12 })).rejects.toThrow();
    await expect(readFile(path.join(s.temp, 'Editor.bin'))).rejects.toThrow();
  });

  it('opens as bytes only when asked, and as base64 text otherwise', async () => {
    const s = await sessionFor();
    const run = runner({ convert: async (_r: string, _f: string, to: string) => writeFile(to, Buffer.from([0, 1, 2, 127, 128, 254, 255])) });
    const text = await run(s.token, 'open_file', {});
    expect(typeof text).toBe('string');
    const bytes = await run(s.token, 'open_file', { bytes: true });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(bytes as Uint8Array)).toEqual(Buffer.from(text as string, 'base64'));
  });
});

describe('opening a file that cannot be opened', () => {
  it('tells each cause apart, in words that never name a folder', async () => {
    const message = async (prep: (s: OfficeSession) => Promise<void> | void, rel = 'docs/file.docx', extra = {}) => {
      const s = await sessionFor(MEMO, rel);
      await prep(s);
      const m = await failure(runner({ convert: fakeDoc, ...extra })(s.token, 'open_file', {}));
      expect(m).not.toContain(dir);
      expect(m).not.toMatch(/[\\/]/);
      return m;
    };
    const tooLarge = await message(async (s) => {
      // A sparse file: the size is real to stat, but no disk space is used.
      const fh = await open(s.path, 'r+');
      await fh.truncate(OFFICE_MAX_BYTES + 1);
      await fh.close();
    });
    const protectedFolder = await message(() => {}, 'repo/.git/memo.docx');
    const missing = await message((s) => rm(s.path));
    // Gone between the checks and the translation: the translator's own ENOENT reads the same as missing.
    const vanished = await message(() => {}, 'docs/v.docx', {
      convert: async () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT', path: path.join(dir, 'docs/v.docx') }); },
    });
    const unsupportedOpen = await message(() => {}, 'docs/notes.odt');
    const reasons = [tooLarge, protectedFolder, missing, unsupportedOpen];
    expect(vanished).toBe(missing);
    if (CAN_CHMOD) reasons.push(await message((s) => chmod(s.path, 0o000)));
    expect(new Set(reasons).size).toBe(reasons.length);
    // Saving an unsupported type says something other than opening it did.
    const s = await sessionFor(MEMO, 'docs/other.odt');
    const run = runner({ convert: fakeDoc });
    await typed(run, s);
    expect(await failure(save(run, s))).not.toBe(unsupportedOpen);
  });
});

describe('saving that fails', () => {
  let n = 0;
  async function saveMessage(convertWith: (...a: never[]) => Promise<unknown>, prep?: (s: OfficeSession) => Promise<void>) {
    const s = await sessionFor(MEMO, `docs${n++}/file.docx`);
    const run = runner({ convert: convertWith as never });
    await typed(run, s);
    await prep?.(s);
    const m = await failure(save(run, s));
    // WHY: the editor frame is the least-trusted party; it must never learn where a file lives.
    expect(m).not.toContain(dir);
    expect(m).not.toMatch(/[\\/]/);
    return m;
  }
  const throwing = (e: unknown) => async () => { throw e; };
  const coded = (code: string) => throwing(Object.assign(new Error(`${code}: at '${dir}/x'`), { code }));

  it('gives each kind of failure its own message, with no cause guessed for the unknown ones', async () => {
    const general = await saveMessage(throwing(new X2tError('x2t failed (1)', 1, `bad input ${dir}/x`)));
    const denied = await saveMessage(coded('EACCES'));
    const full = await saveMessage(coded('ENOSPC'));
    const readOnlyDisk = await saveMessage(coded('EROFS'));
    const slow = await saveMessage(throwing(new X2tError('x2t failed (timeout)', 'timeout', `stuck on ${dir}/x`)));
    expect(await saveMessage(coded('EPERM'))).toBe(denied);
    expect(await saveMessage(throwing(new Error(`something odd at ${dir}/y`)))).toBe(general);
    expect(new Set([general, denied, full, readOnlyDisk, slow]).size).toBe(5);
    if (CAN_CHMOD) {
      // The real disk answers the same way the translator's error does.
      expect(await saveMessage(fakeDoc, (s) => chmod(s.path, 0o444))).toBe(denied);
      let folder = '';
      const refusing = await saveMessage(fakeDoc, async (s) => { folder = path.dirname(s.path); await chmod(folder, 0o555); }).finally(() => chmod(folder, 0o755));
      expect(refusing).not.toBe(denied);
      expect(refusing).not.toBe(general);
    }
    // Storing the editor's copy hits a full disk: the same "disk is full" answer, not the general one.
    const s = await sessionFor(MEMO, 'docs/two.docx');
    vi.spyOn(fsNode, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    expect(await failure(typed(runner({ convert: fakeDoc }), s))).toBe(full);
  });

  // WHY: the converter's error output names paths and can quote the document; desktop.log goes into bug reports.
  it("never writes the converter's error text to the app log, only its exit code, length and known markers", async () => {
    const stderr = `Uncaught TypeError: cannot read "Maria Salary 85,000 confidential" in ${dir}/docs/file.docx\nstd::bad_alloc`;
    await saveMessage(throwing(new X2tError('x2t failed (89)', 89, stderr)));
    const written = JSON.stringify(vi.mocked(log).mock.calls);
    expect(written).not.toMatch(/Maria|85,000|file\.docx/);
    expect(written).not.toContain(dir);
    expect(written).toContain('"exit":89');
    expect(written).toContain(`"outputLength":${stderr.length}`);
    expect(written).toContain('"markers":["std::bad_alloc","Uncaught","TypeError"]');
  });

  it.each([
    ['the translator crashes after writing half a file', async (_r: string, _f: string, to: string) => { await writeFile(to, 'half'); throw new Error('x2t crashed'); }],
    ['the translator writes something that is not a document', async (_r: string, _f: string, to: string) => { await writeFile(to, 'not a zip at all'); }],
  ])("leaves the person's file as it was, and no private folder behind, when %s", async (_name, translate) => {
    const s = await sessionFor();
    const original = await readFile(s.path);
    let privateDir = '';
    const run = runner({ convert: (async (r: string, f: string, to: string) => { privateDir = path.dirname(to); return translate(r, f, to); }) as never });
    await typed(run, s);
    await expect(save(run, s)).rejects.toThrow();
    expect(await readFile(s.path)).toEqual(original);
    expect(privateDir).not.toBe('');
    expect(existsSync(privateDir)).toBe(false);
    expect(await filesBeside(s.path)).toEqual(['file.docx']);
  });

  it('removes a leftover partial editor file when writing it fails', async () => {
    const s = await sessionFor();
    const run = runner();
    // A directory where the final Editor.bin should go makes the rename fail after the write.
    await mkdir(path.join(s.temp, 'Editor.bin', 'blocker'), { recursive: true });
    await expect(typed(run, s)).rejects.toThrow();
    expect((await readdir(s.temp)).filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  it('refuses to save a file deleted or renamed after it opened, and never brings it back', async () => {
    for (const how of ['deleted', 'renamed'] as const) {
      const s = await sessionFor(MEMO, `docs/${how}.docx`);
      const run = runner({ convert: fakeDoc });
      await run(s.token, 'open_file', {}).catch(() => {}); // stamps the file as it was opened
      await typed(run, s);
      const renamed = path.join(path.dirname(s.path), 'renamed-away.docx');
      const before = await readFile(s.path);
      if (how === 'deleted') await rm(s.path); else await fsNode.rename(s.path, renamed);
      await expect(save(run, s)).rejects.toThrow();
      expect(existsSync(s.path)).toBe(false);
      if (how === 'renamed') expect(await readFile(renamed)).toEqual(before);
    }
  });
});

describe('a save that goes through', () => {
  // The names to try: an ordinary one, and one too long to fit inside the hidden folder's own name
  // (80 three-byte characters = 240 bytes: a legal file name, but "." + name + ".office-save-XXXXXX" is not).
  it.each(['file.docx', `${'文'.repeat(80)}.docx`])('translates in a private folder beside %s that only its owner can enter, and sweeps old leftovers', async (name) => {
    const s = await sessionFor(MEMO, `docs/${name}`);
    if (CAN_CHMOD) await chmod(s.path, 0o600);
    const stale = await leftover(s.path, 2 * HOUR_MS, 'stale1');
    const fresh = await leftover(s.path, 5 * 60_000, 'fresh1'); // a save of a few minutes ago may still be running
    let parent = '';
    let mode = -1;
    const run = runner({
      convert: async (r: string, f: string, to: string) => {
        parent = path.dirname(to);
        mode = (await stat(parent)).mode & 0o777;
        await fakeDoc(r, f, to);
      },
    });
    await typed(run, s);
    expect(await save(run, s)).toBe('ok');
    expect(path.dirname(parent)).toBe(path.dirname(s.path));
    expect(existsSync(parent)).toBe(false);
    expect(await head(s.path)).toBe('PK\x03\x04');
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    if (process.platform !== 'win32') expect(mode).toBe(0o700);
    if (CAN_CHMOD) expect((await stat(s.path)).mode & 0o777).toBe(0o600);
  });

  it('runs the translator again for a save asked for mid-translation, but only once for saves queued back to back', async () => {
    const s = await sessionFor();
    let runs = 0;
    const entered = deferred();
    const gate = deferred();
    const run = runner({
      convert: async (r: string, f: string, to: string) => {
        runs++;
        if (runs === 1) { entered.resolve(); await gate.promise; }
        await echoDoc(r, f, to);
      },
    });
    await typed(run, s, 'A');
    const first = save(run, s);
    let idle = false;
    const idling = awaitIdle().then(() => (idle = true));
    await entered.promise;
    const second = save(run, s);
    // settle: give awaitIdle the time to (wrongly) finish while a save is still translating.
    await new Promise((r) => setImmediate(r));
    expect(idle).toBe(false);
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual(['ok', 'ok']);
    await idling;
    expect(runs).toBe(2);
    // Four requests at once collapse into one translation, and the newest edits are the ones that land.
    runs = 0;
    const burst = await Promise.all([typed(run, s, 'B'), save(run, s), save(run, s), run(s.token, 'save_changes', { changes: [] })]);
    expect(burst).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(runs).toBe(1);
    runs = 0;
    await Promise.all([typed(run, s, 'older'), save(run, s), typed(run, s, 'newer'), save(run, s)]);
    expect(await readFile(s.path)).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('newer')]));
    expect(runs).toBeLessThanOrEqual(2);
    expect(await filesBeside(s.path)).toEqual(['file.docx']);
  });
});

describe('saving and copying when a file or folder is not there', () => {
  it('saves a file never opened here that has since gone (nothing says it was moved away), recreating it', async () => {
    const s = await sessionFor();
    const run = runner({ convert: fakeDoc });
    await typed(run, s);
    await rm(s.path); // no open_file ran, so the file was never stamped as opened
    expect(await save(run, s)).toBe('ok');
    expect(await head(s.path)).toBe('PK\x03\x04');
  });

  it('copies the editor\'s kept bytes of a document that has no pictures folder at all', async () => {
    const s = await sessionFor();
    const run = runner({ convert: echoDoc });
    const target = path.join(dir, 'copies', 'no-pictures.docx');
    await mkdir(path.dirname(target), { recursive: true });
    expect(existsSync(path.join(s.temp, 'media'))).toBe(false);
    await run.saveCopy(s.token, target, b64('kept bytes'));
    expect(await readFile(target)).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('kept bytes')]));
  });
});

describe('quitting the app', () => {
  it("refuses every command once quit started, and abandons a save still translating, leaving the user's file untouched", async () => {
    vi.resetModules(); // WHY: the closing switch is module state; it must not leak into the other tests
    const m = await import('../../src/main/office/office-commands');
    const s = await sessionFor();
    const original = await readFile(s.path);
    const entered = deferred();
    const gate = deferred();
    const run = m.createOfficeCommands({ root: ROOT, sessions, convert: async (r, f, to) => { entered.resolve(); await gate.promise; await fakeDoc(r, f, to); } });
    await typed(run, s);
    const saving = failure(save(run, s));
    await entered.promise;
    m.stopOfficeCommands();
    gate.resolve();
    const abandoned = await saving;
    // Later commands (a read-only question, a write) are refused in the same words as the abandoned save.
    expect(await failure(run(s.token, 'get_system_fonts', {}))).toBe(abandoned);
    expect(await failure(typed(run, s))).toBe(abandoned);
    expect(await readFile(s.path)).toEqual(original);
    expect(await filesBeside(s.path)).toEqual(['file.docx']);
  });
});

describe('closing a document that is still saving', () => {
  const slowEcho = async (r: string, f: string, to: string) => { await new Promise((x) => setTimeout(x, 150)); await echoDoc(r, f, to); };

  it('waits for a save already with main, and for edits queued unawaited just before, before removing the temp folder', async () => {
    const { closable, s } = await closableDoc();
    const run = runner({ convert: slowEcho }, closable);
    await typed(run, s, 'edited');
    // Back to back: the save is queued, then the tab closes (which waits for it).
    const saving = save(run, s);
    const closing = closable.close(s.token);
    expect(closable.get(s.token)).toBeUndefined(); // no new command can reach it now
    await expect(saving).resolves.toBe('ok');
    await closing;
    expect(await readFile(s.path)).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('edited')]));
    expect(existsSync(s.temp)).toBe(false);
    expect(await filesBeside(s.path)).toEqual(['close.docx']);

    const late = await sessionFor(MEMO, 'docs/late.docx', closable);
    const lateRun = runner({ convert: echoDoc }, closable);
    const writing = typed(lateRun, late, 'last words');
    const lateSaving = save(lateRun, late);
    await closable.close(late.token);
    await expect(writing).resolves.toBe('ok');
    await expect(lateSaving).resolves.toBe('ok');
    expect(await readFile(late.path)).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('last words')]));
  });

  it("gives up past the cap: stops the translator, leaves the user's file untouched, and says the same as a refused command", async () => {
    const { closable, s } = await closableDoc(50);
    const original = await readFile(s.path);
    let seen: AbortSignal | undefined;
    const entered = deferred();
    // Stands in for x2t: runs until its abort signal fires, as execFile's kill would end it.
    const stoppable = (_r: string, _f: string, _t: string, _fmt: number, _b: string, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        seen = signal;
        entered.resolve();
        signal?.addEventListener('abort', () => reject(new X2tError('x2t failed (stopped)', 'stopped', '')));
      });
    const run = runner({ convert: stoppable as never }, closable);
    await typed(run, s);
    const saving = failure(save(run, s)); // caught at once: the abort rejects it while the close is awaited
    await entered.promise;
    expect(seen?.aborted).toBe(false);
    await closable.close(s.token); // returns once the 50 ms cap has passed
    expect(seen?.aborted).toBe(true);
    expect(await saving).toBe(await closingMessage());
    expect(await readFile(s.path)).toEqual(original);
    expect(await filesBeside(s.path)).toEqual(['close.docx']);
  });

  it('lets a save still translating after 10 s land, because a normal close waits as long as the translator may run', async () => {
    expect(CLOSE_DRAIN_MS).toBeGreaterThanOrEqual(X2T_TIMEOUT_MS);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { closable, s } = await closableDoc();
    const entered = deferred();
    const gate = deferred();
    const run = runner({ convert: async (r, f, to) => { entered.resolve(); await gate.promise; await echoDoc(r, f, to); } }, closable);
    await typed(run, s, 'slow edits');
    const saving = save(run, s);
    await entered.promise;
    const closing = closable.close(s.token);
    await vi.advanceTimersByTimeAsync(10_000); // well past the old 5 s cap
    gate.resolve();
    await expect(saving).resolves.toBe('ok');
    await closing;
    expect(await readFile(s.path)).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('slow edits')]));
  });

  it.each([1, 2])('makes a re-open wait for the closing save, then opens what it saved (window %i)', async (reopener) => {
    const { closable, s: first } = await closableDoc(undefined, 'docs/reopen.docx');
    const gate = deferred();
    // Opening copies the file to Editor.bin as-is; saving writes PK + Editor.bin once `gate` opens.
    const run = runner({
      convert: async (r, from, to) => {
        if (to.endsWith('Editor.bin')) { await copyFile(from, to); return; }
        await gate.promise;
        await echoDoc(r, from, to);
      },
    }, closable);
    await typed(run, first, 'edited');
    const saving = save(run, first);
    const closing = closable.close(first.token);
    let reopened: OfficeSession | null = null;
    const reopening = closable.open(first.path, reopener).then((s) => (reopened = s));
    // settle: give a re-open that does not wait the time to finish early.
    await new Promise((r) => setTimeout(r, 50));
    expect(reopened).toBeNull();
    gate.resolve();
    await expect(saving).resolves.toBe('ok');
    await closing;
    const second = await reopening;
    expect(second.token).not.toBe(first.token);
    expect(second.senderId).toBe(reopener);
    expect(Buffer.from((await run(second.token, 'open_file', {})) as string, 'base64')).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('edited')]));
  });
});

describe('saving a copy when the file itself cannot be saved', () => {
  /** A session whose file is read-only, with the editor's first edits handed over and a save that failed. */
  async function failedSave() {
    const s = await sessionFor();
    const run = runner({ convert: echoDoc });
    await typed(run, s, 'first edits');
    await chmod(s.path, 0o444);
    await expect(save(run, s)).rejects.toThrow();
    const target = path.join(dir, 'copies', 'memo (copy).docx');
    await mkdir(path.dirname(target), { recursive: true });
    return { s, run, target, unlock: () => chmod(s.path, 0o644) };
  }
  const zipOf = (text: string) => Buffer.concat([ZIP_HEAD, Buffer.from(text)]);

  it('writes the edits to the chosen file, leaves the original alone, and writes again only when the editor sent new bytes', async () => {
    const { s, run, target, unlock } = await failedSave();
    const original = await readFile(s.path);
    expect(run.canCopy(s.token)).toBe(true);
    await run.saveCopy(s.token, target);
    expect(await readFile(s.path)).toEqual(original);
    expect(await readFile(target)).toEqual(zipOf('first edits'));
    expect(await readdir(path.dirname(target))).toEqual(['memo (copy).docx']);
    await expect(run.saveCopyAgain(s.token)).resolves.toEqual({ target, unchanged: true });
    await typed(run, s, 'typed meanwhile');
    await expect(run.saveCopyAgain(s.token)).resolves.toEqual({ target, unchanged: false });
    expect(await readFile(target)).toEqual(zipOf('typed meanwhile'));
    await unlock();
  });

  it('refuses a copy onto a file open in Office (also through a link) or onto the original, and when the last hand-over failed', async () => {
    const { s, run, target, unlock } = await failedSave();
    const other = await sessionFor(NOTICE, 'elsewhere/notice.docx'); // open in another tab/window
    const link = path.join(dir, 'link-to-notice.docx');
    await symlink(other.path, link);
    const open = await failure(run.saveCopy(s.token, other.path));
    expect(await failure(run.saveCopy(s.token, link))).toBe(open);
    const original = await failure(run.saveCopy(s.token, s.path));
    expect(original).not.toBe(open);
    await run.saveCopy(s.token, target);
    const before = await readFile(target);
    vi.spyOn(fsNode, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    await expect(typed(run, s, 'newer')).rejects.toThrow();
    // A copy of the last good bytes would pass as if it held the newer edits: it is refused instead.
    await expect(run.saveCopyAgain(s.token)).rejects.toThrow();
    expect(await readFile(target)).toEqual(before);
    await unlock();
  });

  it('is not offered when the save failed in the translation itself, or before the editor handed over any edits', async () => {
    const s = await sessionFor();
    const run = runner({ convert: (async () => { throw new X2tError('x2t failed (1)', 1, 'boom'); }) as never });
    expect(run.canCopy(s.token)).toBe(false);
    await typed(run, s);
    await expect(save(run, s)).rejects.toThrow();
    expect(run.canCopy(s.token)).toBe(false);
  });
});

describe('Save As and export write a separate file', () => {
  const pdfOut = async (_r: string, _f: string, to: string) => { await writeFile(to, '%PDF-1.7 fake'); };
  async function edited(src = MEMO, rel = 'docs/file.docx', convertWith: unknown = echoDoc) {
    const s = await sessionFor(src, rel);
    const run = runner({ convert: convertWith as never });
    await typed(run, s, 'edited');
    return { s, run };
  }

  it('writes the copy, leaves the original and the session where they were, and changes nothing about "save a copy again"', async () => {
    const { s, run } = await edited();
    const original = await readFile(s.path);
    const target = path.join(dir, 'out', 'memo 2.docx');
    await mkdir(path.dirname(target), { recursive: true });
    const old = await leftover(target, 2 * HOUR_MS); // a crashed earlier export's hidden folder
    await run.saveAs(s.token, target);
    await awaitSaveDirSweeps();
    expect(await readFile(target)).toEqual(Buffer.concat([ZIP_HEAD, Buffer.from('edited')]));
    expect(await readFile(s.path)).toEqual(original);
    expect(sessions.get(s.token)?.path).toBe(s.path);
    expect(await readdir(path.dirname(target))).toEqual(['memo 2.docx']);
    expect(existsSync(old)).toBe(false);
    await expect(run.saveCopyAgain(s.token)).resolves.toBeNull();
  });

  it('asks the translator for the format the name ends in, checks the output is that kind of file, and passes the editor\'s checked choices', async () => {
    const asked: number[] = [];
    const extras: unknown[] = [];
    const { s, run } = await edited(MEMO, 'docs/file.docx', async (r: string, f: string, to: string, fmt: number) => { asked.push(fmt); await pdfOut(r, f, to); });
    await run.saveAs(s.token, path.join(dir, 'memo.pdf'));
    expect(asked).toEqual([FORMAT.pdf]);
    expect((await readFile(path.join(dir, 'memo.pdf'))).toString('latin1')).toBe('%PDF-1.7 fake');
    // A "PDF" that is not one is never put in place.
    const bad = await edited(MEMO, 'docs/other.docx', fakeDoc);
    await expect(bad.run.saveAs(bad.s.token, path.join(dir, 'bad.pdf'))).rejects.toThrow();
    expect(existsSync(path.join(dir, 'bad.pdf'))).toBe(false);
    // The editor's CSV choices reach the translator; a format that takes none gets none.
    const sheet = await edited(LEDGER, 'docs/sheet.xlsx', async (_r: string, _f: string, to: string, _fmt: number, _t: string, _s?: AbortSignal, extra?: unknown) => {
      extras.push(extra);
      await writeFile(to, to.endsWith('.csv') ? 'a;b\n' : 'PK\x03\x04zip');
    });
    await sheet.run.saveAs(sheet.s.token, path.join(dir, 'sheet.csv'), { text: { codePage: 44, delimiter: [2], delimiterChar: null } });
    await sheet.run.saveAs(sheet.s.token, path.join(dir, 'sheet.xlsx'), { text: { codePage: 44, delimiter: [2] } });
    expect(extras).toEqual([
      { allFontsPath: undefined, params: { csvEncoding: 44, csvDelimiter: 2 } },
      { allFontsPath: undefined, params: {} },
    ]);
  });

  it('refuses another kind of file, a name without a type, a protected folder, the original and a file open in Office, each for its own reason', async () => {
    const { s, run } = await edited();
    await mkdir(path.join(dir, 'repo', '.git'), { recursive: true });
    const other = await sessionFor(NOTICE, 'elsewhere/notice.docx');
    const wrongKind = await failure(run.saveAs(s.token, path.join(dir, 'memo.xlsx')));
    expect(await failure(run.saveAs(s.token, path.join(dir, 'memo')))).toBe(wrongKind);
    const reasons = [
      wrongKind,
      await failure(run.saveAs(s.token, path.join(dir, 'repo', '.git', 'memo.docx'))),
      await failure(run.saveAs(s.token, s.path)),
      await failure(run.saveAs(s.token, other.path)),
    ];
    expect(new Set(reasons).size).toBe(4);
    expect(await readdir(path.join(dir, 'repo', '.git'))).toEqual([]);
    expect(existsSync(path.join(dir, 'memo.xlsx'))).toBe(false);
    // Whatever the disk says, the editor is never told where the file is.
    const denied = await edited(MEMO, 'docs/denied.docx', async () => { throw Object.assign(new Error(`EACCES: denied '${dir}/x'`), { code: 'EACCES' }); });
    expect(await failure(denied.run.saveAs(denied.s.token, path.join(dir, 'x.docx')))).not.toContain(dir);
  });
});

describe('leftover save folders that a crash left behind', () => {
  it('are removed when the document opens (a fresh one is left alone), and a failed cleanup never fails the open', async () => {
    const s = await sessionFor();
    const stale = await leftover(s.path, 2 * HOUR_MS);
    const fresh = await leftover(s.path, 5 * 60_000);
    const run = runner({ convert: fakeDoc });
    await run(s.token, 'open_file', {});
    await awaitSaveDirSweeps();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);

    const t = await sessionFor(MEMO, 'docs2/file.docx');
    const stuck = await leftover(t.path, 2 * HOUR_MS);
    const folder = path.dirname(t.path);
    const real = fsNode.readdir.bind(fsNode);
    vi.spyOn(fsNode, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) =>
      p === folder ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : (real as (...a: unknown[]) => unknown)(p, ...rest)) as never);
    await expect(run(t.token, 'open_file', {})).resolves.toEqual(expect.any(String));
    await awaitSaveDirSweeps();
    expect(vi.mocked(fsNode.readdir)).toHaveBeenCalledWith(folder);
    expect(existsSync(stuck)).toBe(true); // the cleanup could not look; nothing else changed
  });
});

describe('a copy from an editor kept across a version restore', () => {
  /** A translator stand-in that records what a copy's media folder held when it ran. */
  function recordingConvert(seen: Array<Record<string, string>>, gate?: Promise<void>, entered?: () => void) {
    return async (r: string, from: string, to: string) => {
      // The document's own saves translate <temp>/Editor.bin; a copy translates its private copy.
      if (!path.basename(path.dirname(from)).startsWith('copy-')) {
        entered?.();
        if (gate) await gate;
        return fakeDoc(r, from, to);
      }
      const media = path.join(path.dirname(from), 'media');
      const files: Record<string, string> = {};
      for (const n of await readdir(media).catch(() => [] as string[])) files[n] = (await readFile(path.join(media, n))).toString('utf8');
      seen.push(files);
      return fakeDoc(r, from, to);
    };
  }
  /** The editor's pictures before the restore, put aside, then the reload rebuilds media/ from the restored file. */
  async function restoredSession(run: Run, s: OfficeSession) {
    await mkdir(path.join(s.temp, 'media'), { recursive: true });
    await writeFile(path.join(s.temp, 'media', 'image1.png'), 'kept editor picture');
    await run.keepMedia(s.token);
    await rm(path.join(s.temp, 'media'), { recursive: true, force: true });
    await mkdir(path.join(s.temp, 'media'), { recursive: true });
    await writeFile(path.join(s.temp, 'media', 'image1.png'), 'restored file picture');
  }
  const target = () => path.join(dir, 'copies', 'memo (copy).docx');

  it('keeps its own picture over the restored one of the same name, and includes one inserted after the restore', async () => {
    const s = await sessionFor();
    const seen: Array<Record<string, string>> = [];
    const run = runner({ convert: recordingConvert(seen) as never });
    await restoredSession(run, s);
    // Insert → Picture after the restore stores it in <temp>/media.
    await writeFile(path.join(s.temp, 'media', 'picture-0123456789abcdef.png'), 'inserted after restore');
    await mkdir(path.dirname(target()), { recursive: true });
    await run.saveCopy(s.token, target(), b64('kept editor bytes'));
    expect(seen).toEqual([{ 'image1.png': 'kept editor picture', 'picture-0123456789abcdef.png': 'inserted after restore' }]);
  });

  it('copies from raw bytes just as from text', async () => {
    const s = await sessionFor();
    const bins: string[] = [];
    const run = runner({ convert: async (r, from, to) => { bins.push((await readFile(from)).toString('utf8')); return fakeDoc(r, from, to); } });
    await restoredSession(run, s);
    await mkdir(path.dirname(target()), { recursive: true });
    await run.saveCopy(s.token, target(), new Uint8Array(Buffer.from('kept editor bytes')));
    expect(bins).toEqual(['kept editor bytes']);
  });

  it('lets go of the put-aside pictures only after a copy already asked for has used them', async () => {
    const s = await sessionFor();
    const seen: Array<Record<string, string>> = [];
    const gate = deferred();
    const entered = deferred();
    const run = runner({ convert: recordingConvert(seen, gate.promise, entered.resolve) as never });
    await restoredSession(run, s);
    await typed(run, s);
    const saving = save(run, s); // translating, so the copy waits its turn in the document's queue
    await entered.promise;
    await mkdir(path.dirname(target()), { recursive: true });
    const copying = run.saveCopy(s.token, target(), b64('kept editor bytes'));
    const releasing = run.releaseKeptMedia(s.token); // the editor is let go meanwhile (Discard on the close prompt)
    // settle: give a release that does not wait its turn the time to remove the folder.
    await new Promise((r) => setTimeout(r, 50));
    gate.resolve();
    await Promise.all([saving, copying, releasing]);
    expect(seen).toEqual([{ 'image1.png': 'kept editor picture' }]);
    expect((await readdir(s.temp)).filter((n) => n.startsWith('media-kept-'))).toEqual([]);
  });
});

describe.skipIf(!HAS_ADDON)('with the bundled translator', () => {
  const MAGIC: Record<string, string> = { docx: 'PK\x03\x04', odt: 'PK\x03\x04', xlsx: 'PK\x03\x04', ods: 'PK\x03\x04', pptx: 'PK\x03\x04', odp: 'PK\x03\x04', pdf: '%PDF', rtf: '{\\rt' };

  beforeAll(async () => {
    const warm = await mkdtemp(path.join(tmpdir(), 'editing-a-document-warm-'));
    try {
      await convert(ROOT, MEMO, path.join(warm, 'Editor.bin'), FORMAT.bin, warm);
    } finally {
      await rm(warm, { recursive: true, force: true, maxRetries: 3 });
    }
  }, X2T_WARMUP_BUDGET_MS);

  /** Open a file as the editor does and hand its own editor form back as the "edits". */
  async function openedAndEdited(src: string, rel: string, extra: Partial<Parameters<typeof createOfficeCommands>[0]> = {}) {
    const s = await sessionFor(src, rel);
    const run = runner(extra);
    const bin = (await run(s.token, 'open_file', {})) as string;
    await run(s.token, 'write_editor_bin', { data: bin });
    return { s, run, bin };
  }

  it('opens the session\'s own file (ignoring any path the editor names), keeps a picture through a save, and saves atomically', async () => {
    const onOpened = vi.fn(async () => {});
    const onSaved = vi.fn(async () => {});
    const s = await sessionFor(PICTURE, 'docs/pic.docx');
    const before = await readFile(s.path);
    // The date is set BEFORE the open: a file whose date changes after the open counts as "changed outside".
    const old = new Date('2020-01-01T00:00:00Z');
    await utimes(s.path, old, old);
    const run = runner({ onOpened, onSaved });
    const b64Bin = (await run(s.token, 'open_file', { path: '/etc/passwd' })) as string;
    expect(Buffer.from(b64Bin, 'base64')).toEqual(await readFile(path.join(s.temp, 'Editor.bin')));
    expect(onOpened).toHaveBeenCalledWith(s);
    // The pictures are put where office:// serves them, and no job folder is left in the temp.
    expect((await readdir(path.join(s.temp, 'media'))).length).toBeGreaterThan(0);
    expect((await readdir(s.temp)).filter((n) => n.startsWith('job-'))).toEqual([]);
    await run(s.token, 'write_editor_bin', { data: b64Bin });
    expect(await save(run, s)).toBe('ok');
    // A zip stores its entry names uncompressed, so the picture's folder is findable in the bytes.
    expect((await readFile(s.path)).includes('word/media/')).toBe(true);
    expect((await stat(s.path)).mtimeMs).not.toBe(old.getTime());
    expect(noteOwnWrite).toHaveBeenCalledWith(s.path);
    expect(onSaved).toHaveBeenCalledWith(s, before, false);
    expect(await filesBeside(s.path)).toEqual(['pic.docx']);
    expect(typeof (await run(s.token, 'open_file', {}))).toBe('string');
  });

  it('keeps the newest edits when two write-and-save rounds race, through the real translator', async () => {
    const s = await sessionFor();
    const run = runner();
    const a = (await run(s.token, 'open_file', {})) as string;
    const bDir = await mkdtemp(path.join(dir, 'b-'));
    await convert(ROOT, NOTICE, path.join(bDir, 'Editor.bin'), FORMAT.bin, bDir);
    const b = (await readFile(path.join(bDir, 'Editor.bin'))).toString('base64');
    await Promise.all([
      run(s.token, 'write_editor_bin', { data: a }),
      save(run, s),
      run(s.token, 'write_editor_bin', { data: b }),
      save(run, s),
    ]);
    expect(await textOf(s.path)).toContain('Garden Club Notice');
    expect(await filesBeside(s.path)).toEqual(['file.docx']);
  });

  it.each([
    ['a document', NOTICE, 'notice.docx', ['docx', 'odt', 'rtf', 'txt', 'pdf']],
    ['a spreadsheet', path.join(ROOT, 'templates', 'blank.xlsx'), 'sheet.xlsx', ['xlsx', 'ods', 'csv', 'pdf']],
    ['a presentation', path.join(ROOT, 'templates', 'blank.pptx'), 'slides.pptx', ['pptx', 'odp', 'pdf']],
  ])('exports %s to every format its kind offers, leaving the original alone', async (_kind, src, name, exts) => {
    const { s, run } = await openedAndEdited(src, `docs/${name}`);
    const original = await readFile(s.path);
    for (const ext of exts) {
      const target = path.join(dir, 'exports', `out.${ext}`);
      await mkdir(path.dirname(target), { recursive: true });
      await run.saveAs(s.token, target);
      const magic = (await readFile(target)).subarray(0, 4).toString('latin1');
      if (MAGIC[ext]) expect(magic, ext).toBe(MAGIC[ext]);
      else expect((await stat(target)).size, ext).toBeGreaterThan(0);
    }
    expect(await readFile(s.path)).toEqual(original);
  }, X2T_WARMUP_BUDGET_MS);

  it('exports a CSV in the encoding and with the delimiter the editor chose', async () => {
    const { s, run } = await openedAndEdited(LEDGER, 'docs/ledger.xlsx');
    const target = path.join(dir, 'ledger.csv');
    await run.saveAs(s.token, target, { text: { codePage: 44, delimiter: [2], delimiterChar: null } });
    const bytes = await readFile(target);
    expect(bytes.subarray(0, 12).toString('latin1')).toBe('City;Amount;');
    expect(bytes.includes(Buffer.from('Z\xfcrich', 'latin1'))).toBe(true);
  }, X2T_WARMUP_BUDGET_MS);

  it('makes the print PDF of the whole document by default, only the chosen pages when asked, in Office\'s temp and not beside the file', async () => {
    const pageCount = async (file: string) => ((await readFile(file)).toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
    const { s, run } = await openedAndEdited(PAGES, 'docs/pages.docx');
    const whole = await run.printPdf(s.token);
    expect(path.basename(whole.file)).toBe('pages.pdf');
    expect(path.dirname(path.dirname(whole.file))).toBe(path.dirname(s.temp));
    expect(await head(whole.file)).toBe('%PDF');
    expect(await pageCount(whole.file)).toBeGreaterThan(2);
    const two = await run.printPdf(s.token, JSON.stringify({ nativeOptions: { pages: '2-3' } }));
    expect(await pageCount(two.file)).toBe(2);
    await whole.dispose();
    await two.dispose();
    expect(existsSync(path.dirname(whole.file))).toBe(false);
    expect(await filesBeside(s.path)).toEqual(['pages.docx']);
  }, X2T_WARMUP_BUDGET_MS);
});
