// The shared backup → atomic replace → verify → rollback pipeline (doc-comments/
// write-pipeline.ts) behind every xlsx comment write.
import { describe, it, expect, vi } from 'vitest';
import { readFile, writeFile, mkdtemp, rm, stat, chmod, symlink, lstat } from 'fs/promises';
import { promises as fsp } from 'fs';
// WHY dirname/basename (not slicing at the last '/'): a Windows temp path uses
// backslashes, so the slice built a nonsense sibling path and every
// file-open-elsewhere test failed on Windows for that reason alone.
import { basename, dirname, join } from 'path';
import { tmpdir } from 'os';
import { writeFileMutation, backupPathFor } from '../src/main/doc-comments/write-pipeline';

async function withScratchFile<T>(content: string, fn: (target: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-write-pipeline-'));
  const target = join(dir, 'target.xlsx');
  await writeFile(target, content);
  try {
    return await fn(target);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// The backup is one rolling file at a hashed path under ~/.claude/youcoded-doc-backups/
// (backupPathFor), never beside the target, and is kept after success.
describe('write-pipeline — verify-after-write with automatic rollback', () => {
  it('a failed verification restores the original bytes exactly, and keeps the backup copy', async () => {
    await withScratchFile('original bytes', async (target) => {
      const before = await readFile(target);
      const backupPath = backupPathFor(target, '.xlsx.bak');
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => ({ ok: true, bytes: Buffer.concat([bytes, Buffer.from('!')]) }),
        async () => false // the injected fault: verification always fails
      );
      expect(result).toEqual({ ok: false, error: 'verify-failed' });
      expect(await readFile(target)).toEqual(before); // restored byte-for-byte
      // Restore writes beside the target (a rename from ~/.claude cannot cross drives), so the
      // backup stays.
      expect(await readFile(backupPath)).toEqual(before);
    });
  });

  it('the backup exists WHILE verify runs, and is KEPT (not deleted) after a successful write', async () => {
    await withScratchFile('original bytes', async (target) => {
      const backupPath = backupPathFor(target, '.xlsx.bak');
      const before = await readFile(target);
      let sawBackupDuringVerify = false;
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => ({ ok: true, bytes }),
        async () => {
          sawBackupDuringVerify = await exists(backupPath);
          return true;
        }
      );
      expect(result).toEqual({ ok: true });
      expect(sawBackupDuringVerify).toBe(true);
      expect(await exists(backupPath)).toBe(true); // KEPT after success (F5)
      expect(await readFile(backupPath)).toEqual(before); // holds the PRE-write bytes
    });
  });

  it('one rolling backup per file — a second successful write overwrites the same backup path', async () => {
    await withScratchFile('original bytes', async (target) => {
      const backupPath = backupPathFor(target, '.xlsx.bak');
      const firstOriginal = await readFile(target);
      await writeFileMutation<{}, { ok: false; error: string }>(target, '.xlsx.bak', async (bytes) => ({ ok: true, bytes }), async () => true);
      expect(await readFile(backupPath)).toEqual(firstOriginal);

      const secondOriginal = await readFile(target);
      await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => ({ ok: true, bytes: Buffer.concat([bytes, Buffer.from('!')]) }),
        async () => true
      );
      // Same path both times, now holding the SECOND write's pre-write bytes
      // — overwritten in place, never accumulated as a second file.
      expect(backupPathFor(target, '.xlsx.bak')).toBe(backupPath);
      expect(await readFile(backupPath)).toEqual(secondOriginal);
    });
  });

  it('a mutate-level refusal never touches the file at all — no backup, no write', async () => {
    await withScratchFile('original bytes', async (target) => {
      const before = await readFile(target);
      const backupPath = backupPathFor(target, '.xlsx.bak');
      const result = await writeFileMutation<{}, { ok: false; error: 'refused' }>(
        target,
        '.xlsx.bak',
        async () => ({ ok: false, error: 'refused' }),
        async () => true
      );
      expect(result).toEqual({ ok: false, error: 'refused' });
      expect(await readFile(target)).toEqual(before);
      expect(await exists(backupPath)).toBe(false);
    });
  });

  // `verify` gets the ORIGINAL bytes so it can ignore problems that predate the write.
  it('passes the ORIGINAL (pre-write) bytes as verify\'s third argument', async () => {
    await withScratchFile('original bytes', async (target) => {
      const originalOnDisk = await readFile(target);
      let seenOriginal: Buffer | undefined;
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => ({ ok: true, bytes: Buffer.concat([bytes, Buffer.from('!')]) }),
        async (_newBytes, _extra, originalBytes) => {
          seenOriginal = originalBytes;
          return true;
        }
      );
      expect(result).toEqual({ ok: true });
      expect(seenOriginal).toEqual(originalOnDisk);
    });
  });

  // A `verify` callback with FEWER parameters (exactly what xlsx-comments.ts
  // itself still passes, unmodified) must keep type-checking and running —
  // this is the whole reason the new third parameter is additive-only.
  it('still accepts a verify callback that ignores the extra originalBytes parameter', async () => {
    await withScratchFile('original bytes', async (target) => {
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => ({ ok: true, bytes }),
        async () => true // arity 0 — never reads newBytes/extra/originalBytes
      );
      expect(result).toEqual({ ok: true });
    });
  });

  // The tmp file is fsynced before the rename.
  describe('F1 — fsync before rename', () => {
    it('opens the tmp file for fsync before renaming it onto the target', async () => {
      await withScratchFile('original bytes', async (target) => {
        const openSpy = vi.spyOn(fsp, 'open');
        const renameSpy = vi.spyOn(fsp, 'rename');
        try {
          const result = await writeFileMutation<{}, { ok: false; error: string }>(
            target,
            '.xlsx.bak',
            async (bytes) => ({ ok: true, bytes }),
            async () => true
          );
          expect(result).toEqual({ ok: true });
          expect(openSpy.mock.invocationCallOrder.length).toBeGreaterThan(0);
          expect(renameSpy.mock.invocationCallOrder.length).toBeGreaterThan(0);
          // The FIRST fs.open call (the fsync handle on the tmp file) ran
          // strictly before the FIRST fs.rename call.
          expect(openSpy.mock.invocationCallOrder[0]).toBeLessThan(renameSpy.mock.invocationCallOrder[0]);
        } finally {
          openSpy.mockRestore();
          renameSpy.mockRestore();
        }
      });
    });

    it('a failing fsync leaves the target byte-identical and removes the backup it had already written', async () => {
      await withScratchFile('original bytes', async (target) => {
        const before = await readFile(target);
        const backupPath = backupPathFor(target, '.xlsx.bak');
        const originalOpen = fsp.open.bind(fsp);
        // Make the first handle's sync() reject: proves sync(), not just open(), precedes the rename.
        const openSpy = vi.spyOn(fsp, 'open').mockImplementationOnce(async (...args: Parameters<typeof fsp.open>) => {
          const handle = await originalOpen(...args);
          handle.sync = async () => {
            throw new Error('simulated fsync failure');
          };
          return handle;
        });
        try {
          const result = await writeFileMutation<{}, { ok: false; error: string }>(
            target,
            '.xlsx.bak',
            async (bytes) => ({ ok: true, bytes: Buffer.concat([bytes, Buffer.from('!')]) }),
            async () => true
          );
          expect(result).toEqual({ ok: false, error: 'write-failed' });
          expect(await readFile(target)).toEqual(before); // rename never ran
          expect(await exists(backupPath)).toBe(false); // cleaned up — the real target was never touched either way
        } finally {
          openSpy.mockRestore();
        }
      });
    });
  });
});

// Step 0: refuse 'file-open-elsewhere' when a Word/Excel `~$<name>` or LibreOffice
// `.~lock.<name>#` file exists, before any backup, for every caller.
describe('write-pipeline — step 0: refuses a file open elsewhere before backup', () => {
  it('refuses \'file-open-elsewhere\' when a Word/Excel owner file (~$<name>) sits beside the target, before touching the backup or the target', async () => {
    await withScratchFile('original bytes', async (target) => {
      const dir = dirname(target);
      const name = basename(target);
      const ownerFile = join(dir, `~$${name}`);
      await writeFile(ownerFile, 'winword');
      const before = await readFile(target);
      const backupPath = backupPathFor(target, '.xlsx.bak');
      let mutateCalled = false;
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => { mutateCalled = true; return { ok: true, bytes }; },
        async () => true
      );
      expect(result).toEqual({ ok: false, error: 'file-open-elsewhere' });
      expect(mutateCalled).toBe(false); // never even reached mutate/backup
      expect(await exists(backupPath)).toBe(false);
      expect(await readFile(target)).toEqual(before); // the target itself is untouched
    });
  });

  it('refuses \'file-open-elsewhere\' when a LibreOffice lock file (.~lock.<name>#) sits beside the target', async () => {
    await withScratchFile('original bytes', async (target) => {
      const dir = dirname(target);
      const name = basename(target);
      const lockFile = join(dir, `.~lock.${name}#`);
      await writeFile(lockFile, ',destin,localhost,01-01-2026 00:00,file:///home/destin;');
      const backupPath = backupPathFor(target, '.xlsx.bak');
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target,
        '.xlsx.bak',
        async (bytes) => ({ ok: true, bytes }),
        async () => true
      );
      expect(result).toEqual({ ok: false, error: 'file-open-elsewhere' });
      expect(await exists(backupPath)).toBe(false);
    });
  });

  it('proceeds normally once the lock file is gone (the common "since closed it" case)', async () => {
    await withScratchFile('original bytes', async (target) => {
      const dir = dirname(target);
      const name = basename(target);
      const ownerFile = join(dir, `~$${name}`);
      await writeFile(ownerFile, 'winword');
      const firstAttempt = await writeFileMutation<{}, { ok: false; error: string }>(
        target, '.xlsx.bak', async (bytes) => ({ ok: true, bytes }), async () => true
      );
      expect(firstAttempt).toEqual({ ok: false, error: 'file-open-elsewhere' });
      await rm(ownerFile, { force: true });
      const retry = await writeFileMutation<{}, { ok: false; error: string }>(
        target, '.xlsx.bak', async (bytes) => ({ ok: true, bytes }), async () => true
      );
      expect(retry).toEqual({ ok: true });
    });
  });

  it('a sibling file that merely SHARES a prefix (not the exact lock-file shape) does not refuse', async () => {
    await withScratchFile('original bytes', async (target) => {
      const dir = dirname(target);
      // "target.xlsx.bak" and "~$other.xlsx" (a DIFFERENT file's owner marker)
      // must never false-positive against "target.xlsx".
      await writeFile(join(dir, 'target.xlsx.bak'), 'unrelated');
      await writeFile(join(dir, '~$other.xlsx'), 'unrelated');
      const result = await writeFileMutation<{}, { ok: false; error: string }>(
        target, '.xlsx.bak', async (bytes) => ({ ok: true, bytes }), async () => true
      );
      expect(result).toEqual({ ok: true });
    });
  });
});

describe('write-pipeline — concurrency', () => {
  it('two mutations on one file serialize, and neither is lost', async () => {
    await withScratchFile('0', async (target) => {
      const [a, b] = await Promise.all([
        writeFileMutation<{ tag: string }, { ok: false; error: string }>(
          target,
          '.xlsx.bak',
          async (bytes) => ({ ok: true, bytes: Buffer.from(`${bytes.toString()}+a`), tag: 'a' }),
          async () => true
        ),
        writeFileMutation<{ tag: string }, { ok: false; error: string }>(
          target,
          '.xlsx.bak',
          async (bytes) => ({ ok: true, bytes: Buffer.from(`${bytes.toString()}+b`), tag: 'b' }),
          async () => true
        ),
      ]);
      expect(a).toEqual({ ok: true, tag: 'a' });
      expect(b).toEqual({ ok: true, tag: 'b' });
      // Serialized (never interleaved/lost): the final content carries BOTH
      // mutations, one applied after seeing the other's own write, never a
      // read-original-mutate-write race that drops one side.
      const final = (await readFile(target)).toString();
      expect(final).toMatch(/^0(\+a\+b|\+b\+a)$/);
    });
  });
});

describe.skipIf(process.platform === 'win32')('write-pipeline — the file keeps its permissions', () => {
  it('writes through a symlinked document to its target and leaves a private file private', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ycd-write-pipeline-mode-'));
    const real = join(dir, 'private.docx');
    const link = join(dir, 'link.docx');
    await writeFile(real, 'old');
    await chmod(real, 0o600);
    await symlink(real, link);
    const result = await writeFileMutation<{}, { ok: false }>(link, '.docx.bak', async () => ({ ok: true, bytes: Buffer.from('new') }), async () => true);
    expect(result.ok).toBe(true);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, 'utf8')).toBe('new');
    expect((await stat(real)).mode & 0o777).toBe(0o600);
  });
});

// Security: a backup is a whole copy of the person's document.
describe.skipIf(process.platform === 'win32')('write-pipeline — backups are private', () => {
  it('keeps the backup folder and each copy readable only by the person, tightening looser old ones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ycd-write-pipeline-backup-'));
    const target = join(dir, 'f.docx');
    await writeFile(target, 'old');
    const backupPath = backupPathFor(target, '.docx.bak');
    const write = () =>
      writeFileMutation<{}, { ok: false }>(target, '.docx.bak', async () => ({ ok: true, bytes: Buffer.from('new') }), async () => true);
    const modes = async () => [(await stat(dirname(backupPath))).mode & 0o777, (await stat(backupPath)).mode & 0o777];

    await write();
    expect(await modes()).toEqual([0o700, 0o600]);

    await chmod(dirname(backupPath), 0o755);
    await chmod(backupPath, 0o644);
    await write();
    expect(await modes()).toEqual([0o700, 0o600]);
  });
});
