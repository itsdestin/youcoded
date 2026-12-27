// One writer per store root. The lock is SQLite's exclusive lock on `LOCK.db` (node:sqlite, no native dependency of ours): the operating
// system holds it for this process and drops it when the process ends, however it ends, so there is nothing to judge or take over.
// The file stays empty and is never removed. Do not open it anywhere else: on Linux, macOS and Android, closing ANY handle to a file
// drops this process's lock on it.
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { hostOs } from '../../headless/host-os';
import { StoreError } from './errors';

export interface StoreLock {
  release(): Promise<void>;
  /** Throws `store-locked` when the lock file is no longer the one locked (deleted or replaced under a live holder). */
  assertHeld(): Promise<void>;
}

/** Roots this process holds, each with what drops its lock. */
const held = new Map<string, () => void>();

function osLock(file: string): () => void {
  // the iPhone's Node has no node:sqlite, and iOS runs one copy of an app: the check in `held` is the whole lock there
  if (hostOs() === 'ios') return () => {};
  // required here, not imported, so that loading this module does not need it on the iPhone
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=MEMORY'); // or a journal file appears beside it
    db.exec('PRAGMA locking_mode=EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE'); // never committed: the transaction IS the lock
    db.exec('PRAGMA user_version=1'); // or a read-only file locks nothing, and two processes both get it (never committed, so the file stays empty)
  } catch (e) {
    db?.close();
    if (((e as { errcode?: number }).errcode ?? 0) % 256 === 5 /* SQLITE_BUSY */) throw new StoreError('store-locked', 'another process holds it');
    throw new StoreError('corrupt', `LOCK.db cannot be locked (${e instanceof Error ? e.message : String(e)})`);
  }
  const taken = db;
  return () => taken.close();
}

const fileId = (file: string): Promise<string> => fsp.stat(file, { bigint: true }).then((s) => `${s.dev}:${s.ino}`, () => '');

/** Take the exclusive lock on a store root or throw StoreError('store-locked'). */
export async function acquireLock(root: string): Promise<StoreLock> {
  const key = nodePath.resolve(root);
  const file = nodePath.join(key, 'LOCK.db');
  if (held.has(key)) throw new StoreError('store-locked', 'this process already holds it');
  const drop = osLock(file);
  held.set(key, drop);
  const locked = await fileId(file);
  return {
    async release() { if (held.get(key) === drop) { held.delete(key); drop(); } },
    async assertHeld() {
      if (held.get(key) !== drop || (await fileId(file)) !== locked) throw new StoreError('store-locked', 'the lock file was removed or replaced while this store was open');
    },
  };
}

/** Tests only: what the operating system does when the holder dies, for a test that "kills" a store inside its own process. */
export function dropLockAsIfProcessDied(root: string): void {
  const key = nodePath.resolve(root);
  held.get(key)?.();
  held.delete(key);
}
