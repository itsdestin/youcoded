import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The registry must not hand out sessions before it has its own temp base, which is unguessable and
// disposable rather than a fixed shared path.
describe('office session registry lifecycle', () => {
  let mod: typeof import('../../src/main/office/office-session-registry');
  let createdBases: string[] = [];

  beforeEach(async () => {
    vi.resetModules();
    vi.restoreAllMocks();
    mod = await import('../../src/main/office/office-session-registry');
    createdBases = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const base of createdBases) await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });

  it('hands out no sessions before initOfficeSessions() has run', () => {
    expect(mod.getOfficeSessions()).toBeNull();
  });

  it('creates a fresh, randomly-suffixed temp base under the OS temp dir on init', async () => {
    const sessions = await mod.initOfficeSessions();
    const session = await sessions.open('/docs/a.docx', 1);
    const base = path.dirname(session.temp);
    createdBases.push(base);
    expect(base.startsWith(path.join(tmpdir(), 'youcoded-office-'))).toBe(true);
    // WHY not the fixed old name: a shared os.tmpdir()/youcoded-office let a dev instance
    // and the live app collide on the same folder.
    expect(base).not.toBe(path.join(tmpdir(), 'youcoded-office'));
  });

  it('returns the same sessions instance initOfficeSessions() built', async () => {
    const sessions = await mod.initOfficeSessions();
    const session = await sessions.open('/docs/a.docx', 1);
    createdBases.push(path.dirname(session.temp));
    expect(mod.getOfficeSessions()?.get(session.token)).toBe(session);
  });

  // Two module loads stand for two app processes (dev instance and live app): their temp bases must
  // not overlap, so the registry's singleton must not use one fixed path.
  it('gives two separate app instances of this registry non-overlapping bases', async () => {
    const sessionsA = await mod.initOfficeSessions();
    const openedA = await sessionsA.open('/docs/a.docx', 1);
    const baseA = path.dirname(openedA.temp);
    createdBases.push(baseA);

    vi.resetModules();
    const modB: typeof import('../../src/main/office/office-session-registry') = await import(
      '../../src/main/office/office-session-registry'
    );
    const sessionsB = await modB.initOfficeSessions();
    const openedB = await sessionsB.open('/docs/b.docx', 1);
    const baseB = path.dirname(openedB.temp);
    createdBases.push(baseB);

    expect(baseA).not.toBe(baseB);
    expect(baseB.startsWith(baseA)).toBe(false);
    expect(baseA.startsWith(baseB)).toBe(false);
    // Instance B's registry cannot see instance A's session (different registries, and its
    // token was never opened against B).
    expect(modB.getOfficeSessions()?.get(openedA.token)).toBeUndefined();
  });

  it('removes the instance temp base on cleanup', async () => {
    const sessions = await mod.initOfficeSessions();
    const session = await sessions.open('/docs/a.docx', 1);
    const base = path.dirname(session.temp);
    await mod.cleanupOfficeSessions();
    await expect(stat(base)).rejects.toThrow();
  });

  it('stops handing out the registry once cleanup has run, so a later caller cannot reopen into the removed base', async () => {
    const sessions = await mod.initOfficeSessions();
    const session = await sessions.open('/docs/a.docx', 1);
    createdBases.push(path.dirname(session.temp));
    await mod.cleanupOfficeSessions();
    expect(mod.getOfficeSessions()).toBeNull();
  });

  it('keeps the session temp folder until a save in flight finishes, then removes it at quit', async () => {
    const docs = await fsp.mkdtemp(path.join(tmpdir(), 'office-quit-docs-'));
    createdBases.push(docs);
    const file = path.join(docs, 'a.docx');
    await fsp.writeFile(file, 'original');
    const sessions = await mod.initOfficeSessions();
    const s = await sessions.open(file, 1);
    const base = path.dirname(s.temp);
    createdBases.push(base);
    // Same module instance the registry imported (vi.resetModules ran in beforeEach).
    const { createOfficeCommands } = await import('../../src/main/office/office-commands');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // WHY a signal: the negative check below is only meaningful once the save has reached the
    // translator — waiting on this instead of a fixed pause keeps it true under load.
    let entered!: () => void;
    const translating = new Promise<void>((r) => (entered = r));
    let editorBinPresentAtTranslate = false;
    const slow = async (_root: string, from: string, to: string) => {
      entered();
      await gate;
      editorBinPresentAtTranslate = (await stat(from).catch(() => null)) !== null;
      await fsp.writeFile(to, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(64)]));
    };
    const run = createOfficeCommands({ root: '/unused', sessions, convert: slow });
    await run(s.token, 'write_editor_bin', { data: Buffer.from('bin').toString('base64') });
    // WHY a spy and not a stat of the folder: removal runs on a background thread, so "the
    // folder still exists" could pass by luck; "removal was never asked for" cannot.
    const rm = vi.spyOn(fsp, 'rm');
    const removedBase = () => rm.mock.calls.some(([p]) => p === base);
    const saved = run(s.token, 'save_file', {});
    const quit = mod.quitOfficeSessions();
    await translating;
    await new Promise((r) => setImmediate(r));
    expect(removedBase()).toBe(false);
    release();
    expect(await saved).toBe('ok');
    await quit;
    expect(editorBinPresentAtTranslate).toBe(true);
    expect(removedBase()).toBe(true);
    await expect(run(s.token, 'get_system_fonts', {})).rejects.toThrow('Office is closing.');
    expect(mod.getOfficeSessions()).toBeNull();
  });

  // Quit waits a few seconds at most: a save still running is stopped, its file stays as it was, and
  // the edits stay in the recovery journal.
  it('stops a save still running at quit, leaving the file as it was', async () => {
    const docs = await fsp.mkdtemp(path.join(tmpdir(), 'office-quit-docs-'));
    createdBases.push(docs);
    const file = path.join(docs, 'a.docx');
    await fsp.writeFile(file, 'original');
    const sessions = await mod.initOfficeSessions();
    const s = await sessions.open(file, 1);
    createdBases.push(path.dirname(s.temp));
    const { createOfficeCommands } = await import('../../src/main/office/office-commands');
    let entered!: () => void;
    const translating = new Promise<void>((r) => (entered = r));
    // A translator that never finishes on its own; `kill` stands in for quit's killRunningConverters
    // (which only reaches real x2t processes).
    let kill!: () => void;
    const stuck = () => new Promise<void>((_res, rej) => { entered(); kill = () => rej(new Error('x2t failed (stopped)')); });
    const run = createOfficeCommands({ root: '/unused', sessions, convert: stuck as never });
    await run(s.token, 'write_editor_bin', { data: Buffer.from('bin').toString('base64') });
    const saved = run(s.token, 'save_file', {}).catch((e: Error) => e);
    await translating;
    await mod.quitOfficeSessions(50);
    kill();
    expect(await saved).toBeInstanceOf(Error);
    expect(await fsp.readFile(file, 'utf8')).toBe('original');
  });

  // An instance that crashed or was killed leaves the open documents' contents in its temp folder.
  it('removes folders left by instances that are gone, and only those', async () => {
    const make = async (pid?: number) => {
      const base = await fsp.mkdtemp(path.join(tmpdir(), 'youcoded-office-'));
      createdBases.push(base);
      await fsp.mkdir(path.join(base, 'doc-x'));
      if (pid !== undefined) await fsp.writeFile(path.join(base, 'owner.pid'), String(pid));
      return base;
    };
    const gone = await make(spawnSync(process.execPath, ['-e', '']).pid);
    const running = await make(process.pid);
    // No marker: an older build, or one still starting. Never guessed at.
    const unmarked = await make();
    const sessions = await mod.initOfficeSessions();
    createdBases.push(path.dirname((await sessions.open('/docs/a.docx', 1)).temp));
    await vi.waitFor(() => expect(stat(gone)).rejects.toThrow());
    await expect(stat(running)).resolves.toBeTruthy();
    await expect(stat(unmarked)).resolves.toBeTruthy();
  });

  it('has removed the temp folder by the time quit is done', async () => {
    const sessions = await mod.initOfficeSessions();
    const base = path.dirname((await sessions.open('/docs/a.docx', 1)).temp);
    createdBases.push(base);
    const real = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => { await new Promise((r) => setTimeout(r, 50)); await real(p, o); });
    await mod.quitOfficeSessions();
    await expect(stat(base)).rejects.toThrow();
  });

  it('does nothing (not throw) if cleanup runs before any init', async () => {
    await expect(mod.cleanupOfficeSessions()).resolves.toBeUndefined();
  });

  // A failed mkdtemp (full, unwritable or policy-blocked temp dir) must not become an unhandled
  // rejection in startup code.
  describe('initOfficeSessionsSafely()', () => {
    it('resolves to null instead of throwing when the temp base cannot be created', async () => {
      vi.spyOn(fsp, 'mkdtemp').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
      await expect(mod.initOfficeSessionsSafely()).resolves.toBeNull();
    });

    it('leaves getOfficeSessions() answering "not available" after a failed init', async () => {
      vi.spyOn(fsp, 'mkdtemp').mockRejectedValueOnce(new Error('EACCES: permission denied'));
      await mod.initOfficeSessionsSafely();
      expect(mod.getOfficeSessions()).toBeNull();
    });

    it('returns a working registry on success, same as initOfficeSessions()', async () => {
      const sessions = await mod.initOfficeSessionsSafely();
      expect(sessions).not.toBeNull();
      const session = await sessions!.open('/docs/a.docx', 1);
      createdBases.push(path.dirname(session.temp));
      expect(mod.getOfficeSessions()?.get(session.token)).toBe(session);
    });
  });
});
