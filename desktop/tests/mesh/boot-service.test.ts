// A super-host turned on in the app comes back after a restart with nobody signed in: the unit it writes, the hand-over so
// the app and the windowless copy never run together, and the key moving to where that copy can read it.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_UNIT, restartSettingRefused, setBootService, takeOverFromBootService, typedSuperHostIsOn, type BootServiceInput } from '../../src/main/mesh/boot-service';
import { chooseSuperHostSealer, SUPER_HOST_KEY_FILE } from '../../src/main/mesh/superhost-sealer';
import { MeshKeyStore, safeStorageSealer } from '../../src/main/mesh/keystore';
import { holdDataFolder } from '../../src/main/headless/superhost-lock';
import { carryOver } from '../../src/main/mesh/join-sets';
import { freeDeviceName, makeAddEntry, makeGenesisEntry, verifyRosterLog } from '../../src/main/mesh/crypto/roster';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { tmp } from './helpers';

function input(extra: Partial<BootServiceInput> = {}) {
  const calls: string[] = []; const dir = tmp('boot-');
  const i: BootServiceInput = { userData: path.join(dir, 'data'), configDir: path.join(dir, 'config'), execPath: '/opt/YouCoded/youcoded', launcherPath: '/opt/YouCoded/resources/app.asar/dist/main/headless/superhost-main.js', user: 'sam', run: async (c, a) => { calls.push([c, ...a].join(' ')); return { code: 0 }; }, ...extra };
  return { i, calls, unit: path.join(dir, 'config', 'systemd', 'user', APP_UNIT) };
}

// Starting again after a restart is a systemd feature (Linux only): those tests run there.
describe('start after a restart', () => {
  it.runIf(process.platform === 'linux')('writes a unit on the app\'s own data, enables it without starting it, and removes it again', async () => {
    const { i, calls, unit } = input();
    expect(await setBootService(i, true)).toBe(true);
    const text = fs.readFileSync(unit, 'utf8');
    expect(text).toContain(`Environment="YOUCODED_USER_DATA=${i.userData}"`);
    expect(text).toContain('ExecStart="/opt/YouCoded/youcoded"');
    expect(text).not.toContain('SUPERHOST_UPDATES');
    expect(text).toContain('Environment=YOUCODED_SUPERHOST_APP=1');
    expect(calls).toEqual(['systemctl --user daemon-reload', `systemctl --user enable ${APP_UNIT}`, 'loginctl show-user sam --property=Linger --value', 'loginctl enable-linger sam']);
    calls.length = 0;
    expect(await setBootService(i, false)).toBe(true);
    expect(fs.existsSync(unit)).toBe(false);
    expect(fs.existsSync(path.join(i.userData, 'app'))).toBe(false);
    expect(calls[0]).toBe(`systemctl --user disable --now ${APP_UNIT}`);
    expect(calls).toContain('loginctl disable-linger sam');
  });

  it.runIf(process.platform === 'linux')('for an AppImage runs an unpacked copy and never updates or rolls back the app\'s own file', async () => {
    const { i, unit } = input({ appImage: '/home/sam/YouCoded.AppImage' });
    fs.mkdirSync(i.userData, { recursive: true });
    await setBootService(i, true);
    const text = fs.readFileSync(unit, 'utf8');
    expect(text).toContain(`ExecStart="${path.join(i.userData, 'app', 'youcoded')}"`);
    expect(text).toContain('ExecStartPre=');
    expect(text).not.toMatch(/ExecStopPost|SUPERHOST_UPDATES|Restart=always/);
  });

  it('leaves running-while-signed-out alone when it was already on, and notes a refusal', async () => {
    const calls: string[] = [];
    const { i } = input({ run: async (c, a) => { calls.push([c, ...a].join(' ')); return { code: 0, out: c === 'loginctl' && a[0] === 'show-user' ? 'yes\n' : '' }; } });
    await setBootService(i, true); await setBootService(i, false);
    expect(calls.some((c) => c.includes('-linger'))).toBe(false);
    const refusing = input({ run: async (_c, a) => ({ code: a[1] === 'enable' ? 1 : 0 }) }).i;
    expect(await setBootService(refusing, true)).toBe(false);
    expect(restartSettingRefused()).toBe(true);
    await setBootService(refusing, false);
    expect(restartSettingRefused()).toBe(false);
  });

  it.runIf(process.platform === 'linux')('the app stops the windowless copy and holds the data folder, so it cannot start again while the app runs', async () => {
    const { i, calls } = input();
    expect(await takeOverFromBootService(i)).toBe(true);
    expect(calls).toEqual([]); // nothing set up: nothing to stop
    await setBootService(i, true); calls.length = 0;
    expect(await takeOverFromBootService(i)).toBe(true);
    expect(calls).toEqual([`systemctl --user stop ${APP_UNIT}`]);
    expect(await holdDataFolder(i.userData)).toBeNull();
  });

  it('knows the typed command\'s super-host is on for this account', async () => {
    const { i } = input();
    expect(await typedSuperHostIsOn(i)).toBe(false);
    const wants = path.join(i.configDir, 'systemd', 'user', 'default.target.wants'); fs.mkdirSync(wants, { recursive: true });
    fs.writeFileSync(path.join(wants, 'youcoded-superhost.service'), '');
    expect(await typedSuperHostIsOn(i)).toBe(true);
  });

  it('moves the keys from the keeper to the owner-only file, and back once the role has ended', async () => {
    const userData = tmp('keys-'); const meshDir = path.join(userData, 'mesh'); fs.mkdirSync(meshDir, { recursive: true });
    const keeper = () => safeStorageSealer({ isEncryptionAvailable: () => true, encryptString: (v: string) => Buffer.from(`k:${v}`), decryptString: (b: Buffer) => b.toString().slice(2), getSelectedStorageBackend: () => 'gnome_libsecret' });
    const made = await new MeshKeyStore(meshDir, keeper()).loadOrCreate();
    const toFile = await chooseSuperHostSealer({ userData, openKeeper: keeper, preferFile: true });
    expect([toFile.store, toFile.moved]).toEqual(['file', 'to-file']);
    // readable with no keeper at all, as after a restart
    const atBoot = await chooseSuperHostSealer({ userData, openKeeper: () => { throw new Error('unused'); } }).catch(() => null);
    expect(atBoot).toBeNull();
    expect((await new MeshKeyStore(meshDir, toFile.sealer).load())!.identity.deviceId).toEqual(made.identity.deviceId);
    const stays = await chooseSuperHostSealer({ userData, openKeeper: keeper, preferFile: true });
    expect([stays.store, stays.moved]).toEqual(['file', null]);
    const back = await chooseSuperHostSealer({ userData, openKeeper: keeper });
    expect(back.moved).toBe('to-keeper');
    expect(fs.existsSync(path.join(meshDir, SUPER_HOST_KEY_FILE))).toBe(false);
  });
});

describe('two devices of one name', () => {
  it('the one that joins is numbered; others keep theirs', () => {
    expect(freeDeviceName('box', ['laptop'])).toBe('box');
    expect(freeDeviceName('box', ['Box'])).toBe('box 2');
    expect(freeDeviceName('box', ['box', 'box 2'])).toBe('box 3');
    const long = 'x'.repeat(40);
    expect(freeDeviceName(long, [long])).toBe(`${'x'.repeat(38)} 2`);
  });

  it('two groups joining: the second "box" is written as "box 2"', () => {
    const [A, B, C] = [generateIdentity(), generateIdentity(), generateIdentity()];
    const info = (d: typeof A, name: string) => ({ name, platform: 'linux', signKey: d.signKey, agreeKey: d.agreeKey });
    const into = [makeGenesisEntry(A, 'box', 'linux', 1)];
    into.push(makeAddEntry(A, info(B, 'laptop'), [into[0].id], 2));
    // B's old group: B itself and C, which is also called "box"
    const old = [makeGenesisEntry(B, 'laptop', 'linux', 1)];
    old.push(makeAddEntry(B, info(C, 'box'), [old[0].id], 2));
    const out = carryOver({ me: B, old, into, now: 3 });
    expect(verifyRosterLog(out.roster).active().map((d) => d.name).sort()).toEqual(['box', 'box 2', 'laptop']);
  });
});
