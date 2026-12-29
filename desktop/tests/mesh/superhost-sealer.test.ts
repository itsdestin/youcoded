// How a super-host protects its Mesh keys: the OS keeper when usable, else an owner-only key file, and the move between the two.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { MeshKeyStore, MeshKeyStoreRefused, safeStorageSealer, storedKeyKind } from '../../src/main/mesh/keystore';
import { chooseSuperHostSealer, SUPER_HOST_KEY_FILE } from '../../src/main/mesh/superhost-sealer';
import { superHostKeyGate } from '../../src/main/headless/superhost-key';
import { fakeSafeStorage, tmp } from './helpers';

const keeperOf = (backend: string | undefined, available = true) => () => safeStorageSealer(fakeSafeStorage(backend, available), 'linux');
const meshDirOf = (ud: string) => path.join(ud, 'mesh');
const keyPath = (ud: string) => path.join(meshDirOf(ud), SUPER_HOST_KEY_FILE);
// Windows has no owner-only file modes (every file reads as 0666 there); the rest of each test runs on it
const ownerOnly = (file: string): void => { if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600); };

describe('super-host key storage', () => {
  it('uses the OS keeper when it is usable and makes no key file', async () => {
    const ud = tmp('sealer-keeper-');
    const c = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('gnome_libsecret') });
    expect(c).toMatchObject({ store: 'keeper' });
    expect(c.sealer.kind).toBe('os-secret-store');
    expect(fs.existsSync(keyPath(ud))).toBe(false);
  });

  it('with no keeper it falls back to a key file that only the owner can open, and the keys really are sealed with it', async () => {
    const ud = tmp('sealer-file-');
    const c = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') });
    expect(c).toMatchObject({ store: 'file' });
    expect(c.sealer.kind).toBe('key-file');
    ownerOnly(keyPath(ud));
    expect(fs.statSync(keyPath(ud)).size).toBe(32);
    const first = await new MeshKeyStore(meshDirOf(ud), c.sealer).loadOrCreate();
    expect(await storedKeyKind(meshDirOf(ud))).toBe('key-file');
    // a later start with the same keeper answer reads the same identity back through the file
    const again = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf(undefined) });
    expect(again.store).toBe('file');
    const second = await new MeshKeyStore(meshDirOf(ud), again.sealer).load();
    expect(Buffer.from(second!.identity.deviceId).equals(Buffer.from(first.identity.deviceId))).toBe(true);
    // the identity is not readable in the sealed file
    const raw = fs.readFileSync(path.join(meshDirOf(ud), 'group.bin'));
    expect(raw.includes(Buffer.from(first.identity.deviceId))).toBe(false);
  });

  it('an empty key file left by a crash holds no key: it is replaced, and two starts at once end with one and the same key', async () => {
    const ud = tmp('sealer-empty-'); fs.mkdirSync(meshDirOf(ud), { recursive: true }); fs.writeFileSync(keyPath(ud), '', { mode: 0o600 });
    const [a, b] = await Promise.all([chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf(undefined) }), chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf(undefined) })]);
    expect(fs.statSync(keyPath(ud)).size).toBe(32);
    ownerOnly(keyPath(ud));
    const sealed = a.sealer.seal(Buffer.from('hello'));
    expect(b.sealer.open(sealed).toString()).toBe('hello');                       // both starts hold the key that is on disk
    expect(fs.readdirSync(meshDirOf(ud))).toEqual([SUPER_HOST_KEY_FILE]);         // no temp file left
  });
  it('an empty key file with keys sealed under it is still refused as damaged', async () => {
    const ud = tmp('sealer-empty2-');
    const c = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf(undefined) });
    await new MeshKeyStore(meshDirOf(ud), c.sealer).loadOrCreate();
    fs.writeFileSync(keyPath(ud), '');
    await expect(chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf(undefined) })).rejects.toMatchObject({ code: 'corrupt' });
  });
  it('a key file with wider permissions is tightened and a damaged one is refused', async () => {
    const ud = tmp('sealer-perm-');
    await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') });
    await new MeshKeyStore(meshDirOf(ud), (await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') })).sealer).loadOrCreate();
    fs.chmodSync(keyPath(ud), 0o644);
    await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') });
    ownerOnly(keyPath(ud));
    fs.writeFileSync(keyPath(ud), 'short');
    await expect(chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') })).rejects.toMatchObject({ code: 'corrupt' });
  });

  it('keys sealed by a file whose key is gone are never replaced by a new identity', async () => {
    const ud = tmp('sealer-gone-');
    const c = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') });
    await new MeshKeyStore(meshDirOf(ud), c.sealer).loadOrCreate();
    const before = fs.readFileSync(path.join(meshDirOf(ud), 'group.bin'));
    fs.unlinkSync(keyPath(ud));
    await expect(chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') })).rejects.toMatchObject({ code: 'corrupt' });
    expect(fs.readFileSync(path.join(meshDirOf(ud), 'group.bin')).equals(before)).toBe(true);
    expect(fs.existsSync(keyPath(ud))).toBe(false);
  });

  it('when the desktop session unlocks and the keeper becomes usable, the keys move under it, the same identity stays and the file is removed', async () => {
    const ud = tmp('sealer-up-');
    const f = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('basic_text') });
    const made = await new MeshKeyStore(meshDirOf(ud), f.sealer).update((k) => { k.receiverSaves = 7; });
    const moved = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('gnome_libsecret') });
    expect(moved).toMatchObject({ store: 'keeper', moved: 'to-keeper' });
    expect(await storedKeyKind(meshDirOf(ud))).toBe('os-secret-store');
    expect(fs.existsSync(keyPath(ud))).toBe(false);
    const back = await new MeshKeyStore(meshDirOf(ud), moved.sealer).load();
    expect(back!.receiverSaves).toBe(7);
    expect(Buffer.from(back!.identity.deviceId).equals(Buffer.from(made.identity.deviceId))).toBe(true);
  });

  it('keys held by the keeper while it is locked are not opened and not replaced; they open again once it is back', async () => {
    const ud = tmp('sealer-lock-');
    const k = await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('gnome_libsecret') });
    await new MeshKeyStore(meshDirOf(ud), k.sealer).loadOrCreate();
    const before = fs.readFileSync(path.join(meshDirOf(ud), 'group.bin'));
    await expect(chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('gnome_libsecret', false) })).rejects.toMatchObject({ code: 'unavailable' });
    expect(fs.readFileSync(path.join(meshDirOf(ud), 'group.bin')).equals(before)).toBe(true);
    expect(fs.existsSync(keyPath(ud))).toBe(false);
    expect((await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('gnome_libsecret') })).store).toBe('keeper');
  });

  it('a lost keeper key is still its own refusal and creates nothing', async () => {
    const ud = tmp('sealer-lost-');
    await expect(chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('key_lost') })).rejects.toBeInstanceOf(MeshKeyStoreRefused);
    expect(fs.existsSync(meshDirOf(ud))).toBe(false);
  });

  it('the key file lives in the Mesh folder and no other source file names it, so no sync, backup or chat list can reach it', () => {
    const root = path.resolve(__dirname, '../../src/main');
    const hits = execFileSync('grep', ['-rlF', '--include=*.ts', '-e', 'super-host.key', root], { encoding: 'utf8' }).split('\n').filter(Boolean).filter((f) => !f.endsWith('.test.ts')).map((f) => path.relative(root, f).split(path.sep).join('/')).sort();
    expect(hits).toEqual(['mesh/superhost-sealer.ts']);
  });

  it('the start check never refuses for want of a keeper; a locked keeper says it will retry, a lost key does not', async () => {
    const gate = (backend: string, avail = true, ud = tmp('gate-')) => superHostKeyGate({ userData: ud, safeStorage: fakeSafeStorage(backend, avail), backend: () => backend, testMode: false });
    expect(await gate('basic_text')).toEqual({ ok: true, store: 'file' });
    expect(await gate('unknown')).toEqual({ ok: true, store: 'file' });
    expect(await gate('gnome_libsecret')).toEqual({ ok: true, store: 'keeper' });
    expect(await gate('key_lost')).toMatchObject({ ok: false, reason: 'key-lost', retry: false });
    const ud = tmp('gate-lock-');
    expect(await gate('gnome_libsecret', true, ud)).toMatchObject({ ok: true });
    await new MeshKeyStore(meshDirOf(ud), (await chooseSuperHostSealer({ userData: ud, openKeeper: keeperOf('gnome_libsecret') })).sealer).loadOrCreate();
    expect(await gate('gnome_libsecret', false, ud)).toMatchObject({ ok: false, reason: 'unavailable', retry: true });
    expect(await superHostKeyGate({ userData: tmp('gate-t-'), safeStorage: fakeSafeStorage('basic_text'), backend: () => 'basic_text', testMode: true })).toEqual({ ok: true, store: 'test' });
  });
});
