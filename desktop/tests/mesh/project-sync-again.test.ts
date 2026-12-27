// A stopped project can sync again, only by a person's press (owner, Q-70 "again"): on every device that had it, and a stop the presser had not seen still wins.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { liveStops, stopKey } from '../../src/main/mesh/control/settings';
import os from 'node:os';
import { readProjectRegistry } from '../../src/main/sync-spaces/project-registry';
import { setDeviceSyncProjects, startSyncSpaces, stopSyncSpaces, syncSpacesImportProject, syncSpacesStatus, syncSpacesStopProject } from '../../src/main/sync-spaces/service';
import { saved, serviceWorld } from './service-world';
import { MeshProject } from '../../src/main/mesh/files/project';
import { MeshFilesTransport } from '../../src/main/mesh/files/transport';
import { KIND_TIP } from '../../src/main/mesh/files/wire';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
const ID = 'proj-L';
const read = (root: string, f: string): string => fs.readFileSync(path.join(root, f), 'utf8');
const write = (root: string, f: string, text: string): void => { fs.writeFileSync(path.join(root, f), text); };
const marked = (): string => {
  const d = path.join(tmp('again-'), 'projL'); fs.mkdirSync(path.join(d, '.youcoded', 'mesh-files'), { recursive: true });
  write(d, '.youcoded/mesh-files/owner', `mesh-files\nproject: ${ID}\n`); write(d, 'app.py', 'start\n');
  return d;
};
async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const lists: Record<string, { on: string[]; off: string[]; all: string[] }> = { A: { on: [], off: [], all: [] }, B: { on: [], off: [], all: [] } };
  const extra = (n: string) => ({ oldSyncTwoWay: () => false, syncedProjects: async () => lists[n] });
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const ra = marked(); const rb = marked();
  await A.svc.shareFolder(ra);
  await (B.svc.projectOwner as unknown as { joinExisting(id: string, folder: string): Promise<unknown> }).joinExisting(ID, rb); await B.svc.shareFolder(rb);
  write(ra, 'first.txt', 'from A\n');
  await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return fs.existsSync(path.join(rb, 'first.txt')); }, 'combined', 120_000, 500);
  const reboot = async (n: 'A' | 'B') => { const d = await W.boot(n, extra(n)); await d.svc.reconcileSyncedProjects(); return d; };
  return { A, B, ra, rb, lists, reboot };
}
type Dev = Awaited<ReturnType<typeof pair>>['A'];
const look = (d: Dev): Promise<void> => d.svc.reconcileSyncedProjects();
const stopped = async (d: Dev): Promise<boolean> => liveStops(await d.svc.settingsOf(stopKey(ID))).length > 0;
/** Both devices have heard of B's Stop and let the project go. */
async function stopBoth(A: Dev, B: Dev, ra: string, rb: string): Promise<void> {
  await B.svc.stopFolder(rb, true);
  await W.until(() => stopped(A), 'A hears the stop', 60_000);
  await look(A);
  expect([A.svc.projectShared(ra), B.svc.projectShared(rb)]).toEqual([false, false]);
}
const shared = (A: Dev, B: Dev, ra: string, rb: string) => W.until(async () => { await look(A); await look(B); return A.svc.projectShared(ra) && B.svc.projectShared(rb); }, 'both share it again', 120_000, 1000);

// "Stopped" is a promise: a Stop pressed on a device that was off the network at the time holds once it is back.
describe('a stop pressed while the presser is offline', () => {
  /** B takes the project off itself and presses "Enable sync" on it again: its own press, knowing of no Stop. */
  const enableOnB = async (B: Dev, rb: string): Promise<void> => {
    await B.svc.stopFolder(rb, false);
    await W.elapse(2_000, 500);   // (two histories set aside in one millisecond would share a name, which no person can do)
    await B.svc.shareFolder(rb, { chosen: true });
    expect(B.svc.projectShared(rb)).toBe(true);
  };
  it.each([
    ['the other device does nothing', 'none'],
    ['the other device had pressed Enable sync before it', 'before'],
    ['the other device presses Enable sync after it, without knowing of it', 'after'],
  ])('%s: it is stopped on both', async (_how, when) => {
    const { A, B, ra, rb } = await pair();
    A.carrier.setOnline(false);
    if (when === 'before') await enableOnB(B, rb);
    await A.svc.stopFolder(ra, true);
    if (when === 'after') await enableOnB(B, rb);
    A.carrier.setOnline(true);
    await W.until(async () => { await look(A); await look(B); return (await stopped(B)) && !B.svc.projectShared(rb); }, 'B stops too', 120_000, 1000);
    for (let i = 0; i < 5; i++) { await look(A); await look(B); await W.elapse(5_000, 1_000); }
    expect([A.svc.projectShared(ra), B.svc.projectShared(rb), await stopped(A), await stopped(B)]).toEqual([false, false, true, true]);
  }, 600_000);
});

describe('a stopped project synced again', () => {
  // A known limit: the new sharing does not know the other computer holds the project until that one says so, and nothing is stored for a computer not known to hold it
  it('a change made before the other computer has been on again waits until both are on together', async () => {
    const { A, ra, rb, reboot } = await pair();
    await W.stop('B');
    await A.svc.stopFolder(ra, true);
    expect(await A.svc.syncAgain(ra)).toBe(true);
    write(ra, 'late.txt', 'only A wrote this\n'); await saved(A, ra);
    const settle = async (d: Dev, root: string) => { for (let i = 0; i < 12; i++) { await look(d); await d.svc.sharedProject(root)?.pump(); await W.elapse(10_000, 1_000); } };
    await settle(A, ra);
    A.svc.appQuitting(); await W.stop('A');
    const B = await reboot('B');
    await settle(B, rb);
    expect([B.svc.projectShared(rb), fs.existsSync(path.join(rb, 'late.txt'))]).toEqual([true, false]);
    const A2 = await reboot('A');
    await W.until(async () => { await look(A2); await look(B); await A2.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return fs.existsSync(path.join(rb, 'late.txt')); }, 'arrives with both on', 120_000, 500);
  }, 600_000);

  it('one press shares it on both; what each changed meanwhile is left alone and asked about', async () => {
    const { A, B, ra, rb } = await pair();
    // updates on their way in and out are not kept with the set-aside history: nothing would ever remove them there
    const waiting = ['out', 'in'].map((d) => path.join(rb, '.youcoded', 'mesh-files', d));
    for (const d of waiting) { fs.mkdirSync(d, { recursive: true }); write(d, 'waiting.bin', 'x'); }
    await stopBoth(A, B, ra, rb);
    const aside = fs.readdirSync(path.join(rb, '.youcoded')).filter((n) => n.startsWith('sync-stopped-'));
    expect(aside).toHaveLength(1);
    expect(fs.readdirSync(path.join(rb, '.youcoded', aside[0], 'mesh-files')).filter((n) => ['in', 'out', 'parked'].includes(n))).toEqual([]);
    write(ra, 'app.py', 'changed on A\n'); write(rb, 'app.py', 'changed on B\n');
    await look(A); await look(B);
    expect(A.svc.projectShared(ra)).toBe(false);   // nothing comes back by itself
    expect(await A.svc.syncAgain(ra)).toBe(true);
    await shared(A, B, ra, rb);
    const asked = async (d: Dev) => (await d.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).includes('diverged');
    await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return (await asked(A)) || (await asked(B)); }, 'asked "same project?"', 120_000, 500);
    expect([read(ra, 'app.py'), read(rb, 'app.py')]).toEqual(['changed on A\n', 'changed on B\n']);
  }, 600_000);

  it.each([
    ['nothing changed', () => undefined, false],
    ['one side edited and added', (ra: string) => { write(ra, 'app.py', 'changed on A\n'); write(ra, 'new.txt', 'new on A\n'); }, false],
    ['one side removed a file', (ra: string) => { fs.rmSync(path.join(ra, 'first.txt')); }, true],
  ])('switched on again with %s', async (_how, change, asks) => {
    const { A, B, ra, rb } = await pair();
    await stopBoth(A, B, ra, rb);
    change(ra);
    await A.svc.syncAgain(ra);
    await shared(A, B, ra, rb);
    const asked = async (d: Dev) => (await d.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).includes('diverged');
    const pump = async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); };
    let everAsked = false;
    const seen = async () => { await pump(); everAsked ||= (await asked(A)) || (await asked(B)); };
    if (asks) {
      await W.until(async () => { await seen(); return everAsked; }, 'asked "same project?"', 120_000, 500);
      expect([fs.existsSync(path.join(rb, 'first.txt')), fs.existsSync(path.join(ra, 'first.txt'))]).toEqual([true, false]);
      return;
    }
    // what A changed reaches B first: B editing before that would be both sides changing, which is asked about
    await W.until(async () => { await seen(); return read(rb, 'app.py') === read(ra, 'app.py'); }, 'B has what A changed', 120_000, 500);
    // an edit made after the press arrives only once the two are one history again
    write(rb, 'after.txt', 'from B\n');
    await W.until(async () => { await seen(); return fs.existsSync(path.join(ra, 'after.txt')); }, 'joined', 120_000, 500);
    expect(everAsked).toBe(false);
    for (const f of ['app.py', 'first.txt', 'new.txt']) expect([f, fs.existsSync(path.join(rb, f)) && read(rb, f)]).toEqual([f, fs.existsSync(path.join(ra, f)) && read(ra, f)]);
  }, 600_000);

  // (`changed`: neither lacks a file of the other's, so both first leave the join to the other)
  it.each([['added', 'late.txt'], ['changed', 'app.py']])('one was off for the last changes (a file %s), so the two differed at the Stop: both ask', async (_how, file) => {
    const { A, ra, rb, reboot } = await pair();
    await W.stop('B');
    write(ra, file, 'only A has this\n'); await saved(A, ra);
    await A.svc.stopFolder(ra, true);
    const B = await reboot('B');
    await W.until(async () => { await look(B); return !B.svc.projectShared(rb); }, 'B stops too', 60_000);
    await A.svc.syncAgain(ra);
    await shared(A, B, ra, rb);
    const asked = async (d: Dev) => (await d.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).includes('diverged');
    await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return (await asked(A)) && (await asked(B)); }, 'both ask', 90_000, 1000);
  }, 600_000);

  // nothing that is said only once may be needed: a live message can be lost, and nothing says it again
  it('the two differed at the Stop, and nothing more of where A stands reaches B after A first says what it has: both still ask', async () => {
    const { A, ra, rb, reboot } = await pair();
    await W.stop('B');
    write(ra, 'app.py', 'only A has this\n'); await saved(A, ra);
    await A.svc.stopFolder(ra, true);
    const B = await reboot('B');
    await W.until(async () => { await look(B); return !B.svc.projectShared(rb); }, 'B stops too', 60_000);
    const proto = MeshFilesTransport.prototype;
    const real = proto.handleFrame;
    let arrived = false; let lost = 0;
    vi.spyOn(proto, 'handleFrame').mockImplementation(async function (this: MeshFilesTransport, f) {
      const toB = (this as unknown as { o: { selfId: string } }).o.selfId === B.svc.status().deviceId;
      if (toB && f.header.kind === KIND_TIP && arrived) { lost++; return; }
      if (toB && f.header.kind === KIND_TIP && (f.body as { count: number }).count > 0) arrived = true;
      return real.call(this, f);
    });
    await A.svc.syncAgain(ra);
    await shared(A, B, ra, rb);
    const asked = async (d: Dev) => (await d.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).includes('diverged');
    await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return (await asked(A)) && (await asked(B)); }, 'both ask', 90_000, 1000);
    expect(lost).toBeGreaterThan(0);
  }, 600_000);

  it('a device that changed nothing never asks while the other, still on, is slow to join', async () => {
    const { A, B, ra, rb } = await pair();
    await stopBoth(A, B, ra, rb);
    write(rb, 'new.txt', 'new on B\n');
    // B hears of A's history and takes a long while to do anything about it
    let slow = true;
    const proto = MeshProject.prototype as unknown as { integrateLocked(...a: unknown[]): Promise<unknown> };
    const real = proto.integrateLocked;
    vi.spyOn(proto, 'integrateLocked').mockImplementation(async function (this: { root: string }, ...a: unknown[]) { return slow && this.root === fs.realpathSync(rb) ? { updated: false, copies: [] } : real.apply(this, a); });
    await A.svc.syncAgain(ra);
    await W.until(async () => { await look(B); return B.svc.projectShared(rb); }, 'B shares it', 60_000, 1000);
    const asked = async () => (await A.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).includes('diverged');
    let everAsked = false;
    const pumpBoth = async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); everAsked ||= await asked(); };
    await W.until(async () => { await pumpBoth(); return false; }, 'a long while', 120_000, 2000).catch(() => undefined);
    expect(everAsked).toBe(false);
    slow = false;
    await W.until(async () => { await pumpBoth(); return fs.existsSync(path.join(ra, 'new.txt')); }, 'B joined', 120_000, 500);
    expect(everAsked).toBe(false);
  }, 600_000);

  it('one side changed and that device goes off: no question, it shows as waited for, and joins when it is back', async () => {
    const p = await pair(); const { B, ra, rb, reboot } = p; let { A } = p;
    await stopBoth(A, B, ra, rb);
    write(rb, 'new.txt', 'new on B\n');
    let off = false;   // B has said what it has, and has done nothing about A's yet
    const proto = MeshProject.prototype as unknown as { integrateLocked(...a: unknown[]): Promise<unknown> };
    const real = proto.integrateLocked;
    const spy = vi.spyOn(proto, 'integrateLocked').mockImplementation(async function (this: { root: string }, ...a: unknown[]) { return !off && this.root === fs.realpathSync(rb) ? { updated: false, copies: [] } : real.apply(this, a); });
    await A.svc.syncAgain(ra);
    await W.until(async () => { await look(B); return B.svc.projectShared(rb); }, 'B shares it', 60_000, 1000);
    const asked = async () => (await A.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)).includes('diverged');
    await W.until(async () => { await B.svc.sharedProject(rb)?.pump(); await A.svc.sharedProject(ra)?.pump(); return Object.keys((await A.svc.sharedProject(ra)!.status()).peers).length > 0; }, 'A has heard of B', 60_000, 1000);
    expect(A.svc.waitingProjects()).toEqual([{ folder: fs.realpathSync(ra), device: '' }]);   // B is on and not there yet: not "Synced", and nobody is called off
    let told: unknown[] = [];   // what the screen would read each time it is told to look again
    const listen = (d: Dev) => { d.svc.onFailingSaves = () => { told.push(d.svc.waitingProjects()); }; d.svc.lookAtProjects(); };
    listen(A);
    await W.stop('B'); off = true;
    // no screen asked, nothing pumped by hand: the screen is told by itself
    await W.until(() => JSON.stringify(told.at(-1)) === JSON.stringify([{ folder: fs.realpathSync(ra), device: 'B' }]), 'told it waits', 600_000, 500);
    let everAsked = false;
    await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); everAsked ||= await asked(); return false; }, 'a long while', 60_000, 2000).catch(() => undefined);
    expect(everAsked).toBe(false);
    expect(A.svc.waitingProjects()).toEqual([{ folder: fs.realpathSync(ra), device: 'B' }]);
    // A's own connection goes: it cannot say B is off, so it names nobody; just after a start it says nothing at all
    A.carrier.setOnline(false);
    expect(A.svc.waitingProjects()).toEqual([{ folder: fs.realpathSync(ra), device: '' }]);
    const early = vi.spyOn(A.svc as unknown as { now(): number }, 'now').mockReturnValue(0);
    expect(A.svc.waitingProjects()).toEqual([]);
    expect(A.svc.whoIsOn()).toBe('starting');
    early.mockRestore();
    expect(A.svc.whoIsOn()).toBe('unknown');
    A.carrier.setOnline(true);
    expect(A.svc.waitingProjects()).toEqual([{ folder: fs.realpathSync(ra), device: 'B' }]);
    spy.mockRestore();
    // and straight after A itself restarts
    await W.stop('A');
    p.lists.A = { on: [ra], off: [], all: [ra] };
    const A2 = await reboot('A');
    expect(A2.svc.projectShared(ra)).toBe(true);
    told = []; listen(A2);
    // (real time: what runs the round after a start is the folder watch)
    await vi.waitFor(async () => { await W.until(() => JSON.stringify(told.at(-1)) === JSON.stringify([{ folder: fs.realpathSync(ra), device: 'B' }]), 'told again after a restart', 1_000, 200); }, { timeout: 20_000, interval: 100 });
    A = A2; told = []; listen(A);
    const back = await reboot('B');
    await W.until(() => told.length > 0 && JSON.stringify(told.at(-1)) === '[]', 'told it no longer waits', 10_000, 500);
    await W.until(async () => { await look(back); await A.svc.sharedProject(ra)?.pump(); await back.svc.sharedProject(rb)?.pump(); everAsked ||= await asked(); return fs.existsSync(path.join(ra, 'new.txt')); }, 'joined', 120_000, 500);
    expect([everAsked, A.svc.waitingProjects()]).toEqual([false, []]);
  }, 600_000);

  it('a press that fails to share leaves the project stopped', async () => {
    const { A, B, ra, rb } = await pair();
    await stopBoth(A, B, ra, rb);
    const share = vi.spyOn(A.svc.projectOwner, 'shareFolder').mockRejectedValueOnce(new Error('disk full'));
    await expect(A.svc.syncAgain(ra)).rejects.toThrow('disk full');
    share.mockRestore();
    expect(await stopped(A)).toBe(true);
  }, 600_000);

  it('the button\'s own call (Enable sync in the window) on a folder outside YouCoded: it moves like a new one and both share it again', async () => {
    const home = tmp('home-'); const spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      const { A, B, ra, rb } = await pair();
      await stopBoth(A, B, ra, rb);
      await startSyncSpaces(async () => [], () => undefined);
      // as boot-hook.ts wires them
      setDeviceSyncProjects({ turnOn: (f) => A.svc.shareFolder(f, { chosen: true }), reconcile: () => A.svc.reconcileSyncedProjects(), stopped: async (f) => (await A.svc.stoppedProjectAt(f)) !== null, again: (f) => A.svc.syncAgain(f) });
      const moved = path.join(home, 'YouCoded', 'Projects', 'projL');
      expect(await syncSpacesImportProject(ra, 'projL', [])).toMatchObject({ ok: true, path: moved });
      await shared(A, B, moved, rb);
      expect(await stopped(A)).toBe(false);
    } finally { setDeviceSyncProjects(null); await stopSyncSpaces(); spy.mockRestore(); }
  }, 600_000);

  it('a device that was off while it was switched on again takes it up when it is back', async () => {
    const { A, B, ra, rb, reboot } = await pair();
    await stopBoth(A, B, ra, rb);
    await W.stop('B');
    await A.svc.syncAgain(ra);
    const again = await reboot('B');
    await shared(A, again, ra, rb);
  }, 600_000);

  it('a device that was off for the stop and the switch-on never stops', async () => {
    const { A, ra, rb, reboot } = await pair();
    await W.stop('B');
    await A.svc.stopFolder(ra, true); await A.svc.syncAgain(ra);
    const B = await reboot('B');
    await shared(A, B, ra, rb);
    expect(await stopped(B)).toBe(false);
  }, 600_000);

  it('pressed on both at once', async () => {
    const { A, B, ra, rb } = await pair();
    await stopBoth(A, B, ra, rb);
    expect(await Promise.all([A.svc.syncAgain(ra), B.svc.syncAgain(rb)])).toEqual([true, true]);
    await shared(A, B, ra, rb);
  }, 600_000);

  it('a stop the presser had not seen wins, on both', async () => {
    const { A, B, ra, rb } = await pair();
    await stopBoth(A, B, ra, rb);
    await B.svc.setSetting(stopKey(ID), 'stops', 'abc123');   // a second Stop made on B, not yet heard by A
    await A.svc.switchOnAgain(ID);
    await W.until(async () => (await stopped(A)) && (await stopped(B)), 'both know the later stop', 60_000);
    await look(A); await look(B);
    expect([A.svc.projectShared(ra), B.svc.projectShared(rb)]).toEqual([false, false]);
  }, 600_000);

  it('quit right after the press: the next start finishes it', async () => {
    const { A, B, ra, rb, reboot } = await pair();
    await stopBoth(A, B, ra, rb);
    await A.svc.switchOnAgain(ID);
    await W.stop('A');
    const again = await reboot('A');
    await shared(again, B, ra, rb);
  }, 600_000);

  it('stopped, renamed by hand, restarted: still off', async () => {
    const { A, B, ra, rb, lists, reboot } = await pair();
    await stopBoth(A, B, ra, rb);
    await W.stop('A'); fs.renameSync(ra, `${ra}-renamed`); lists.A = { on: [`${ra}-renamed`], off: [], all: [`${ra}-renamed`] };
    const again = await reboot('A');
    expect(again.svc.projectShared(`${ra}-renamed`)).toBe(false);
  }, 600_000);

  it('a removed device: its stop is lifted by the press on a device that stayed', async () => {
    const { A, B, ra, rb } = await pair();
    await stopBoth(A, B, ra, rb);
    await A.svc.removeDevice(B.svc.status().deviceId);
    await A.svc.syncAgain(ra);
    await look(A);
    expect([A.svc.projectShared(ra), await stopped(A)]).toEqual([true, false]);
  }, 600_000);
});

describe('one of YouCoded\'s own projects (stopped by name)', () => {
  it('Stop also goes under the shared id; Enable sync on it lifts the stop without moving the folder', async () => {
    const home = tmp('home-'); const spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    const folder = path.join(home, 'YouCoded', 'Projects', 'projL'); fs.mkdirSync(folder, { recursive: true });
    const personal = path.join(home, 'YouCoded', 'Personal');
    let stoppedById: string[] = []; const again: string[] = [];
    await startSyncSpaces(async () => [], () => undefined);
    try {
      setDeviceSyncProjects({ turnOn: async () => undefined, reconcile: async () => undefined, stop: async (_f, _everywhere, tokens) => { stoppedById = tokens ?? []; return true; }, stopped: async () => true, again: async (f) => { again.push(f); return true; } });
      expect(await syncSpacesStopProject('projL')).toEqual({ ok: true });
      const [was] = await readProjectRegistry(personal);
      expect([was.state, stoppedById]).toEqual(['stopped', was.stops]);
      // what the window is told, by the rule the press itself follows
      expect([(await syncSpacesStatus({ sourcePath: folder, name: 'projL' })).staysPut, (await syncSpacesStatus({ sourcePath: folder, name: 'other' })).staysPut]).toEqual([true, false]);
      // a press that ends in an error (the folder is in use; it shares nothing) leaves the name stopped
      setDeviceSyncProjects({ turnOn: async () => undefined, reconcile: async () => undefined, stopped: async () => true, again: async () => { throw new Error('cannot share'); } });
      expect(await syncSpacesImportProject(folder, 'projL', [])).toEqual({ ok: false, error: 'Unable to turn on sync.', path: folder });
      expect((await readProjectRegistry(personal))[0].state).toBe('stopped');
      const outside = path.join(tmp('outside-'), 'projL'); fs.mkdirSync(outside);
      expect(await syncSpacesImportProject(outside, 'projL', [outside])).toMatchObject({ ok: false });
      expect((await readProjectRegistry(personal))[0].state).toBe('stopped');
      setDeviceSyncProjects({ turnOn: async () => undefined, reconcile: async () => undefined, stopped: async () => true, again: async (f) => { again.push(f); return true; } });
      expect(await syncSpacesImportProject(folder, 'projL', [])).toMatchObject({ ok: true, path: folder });
      const [now] = await readProjectRegistry(personal);
      expect([now.state, now.onAgain, again]).toEqual(['active', was.stops, [folder]]);
    } finally { setDeviceSyncProjects(null); await stopSyncSpaces(); spy.mockRestore(); }
  }, 60_000);
});

// A change stored for a device that was off belongs to the run of syncing it was saved in: after a Stop it is never read, also not at a later reconnect or app start.
describe('a change stored before a Stop', () => {
  it.each([['is taken back by the Stop', false], ['could not be taken back, and is dropped unread', true]])('%s', async (_how, cannotTakeBack) => {
    const { A, ra, rb, reboot } = await pair();
    const atServer = (): number[] => (W.hub.groups.get(`project:${ID}`) ?? []).map((f) => f.seq);
    await W.stop('B');
    write(ra, 'app.py', 'only A has this\n'); await saved(A, ra);
    await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); return atServer().length >= 2; }, 'stored', 120_000, 1000);
    const before = atServer(); const old = await A.svc.sharedProject(ra)!.head();
    if (cannotTakeBack) vi.spyOn(A.carrier, 'dropKept').mockRejectedValue(new Error('offline'));
    await A.svc.stopFolder(ra, true);
    expect(atServer().filter((n) => before.includes(n))).toEqual(cannotTakeBack ? before : []);
    let B = await reboot('B');
    await W.until(async () => { await look(B); return !B.svc.projectShared(rb); }, 'B stops too', 60_000);
    // what reaches the project itself: a stored change from before the Stop must not
    const got: string[] = [];
    for (const m of ['onTip', 'onChunk'] as const) {
      const real = MeshProject.prototype[m] as (...a: unknown[]) => unknown;
      vi.spyOn(MeshProject.prototype, m).mockImplementation(function (this: MeshProject, ...a: unknown[]) { const b = a[1] as { tip?: string; newTip?: string }; if ((b.tip ?? b.newTip) === old) got.push(m); return real.apply(this, a) as never; });
    }
    await A.svc.syncAgain(ra);
    await shared(A, B, ra, rb);
    const rounds = async (): Promise<void> => { for (let i = 0; i < 10; i++) { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); await W.elapse(1000, 500); } };
    await rounds();
    B.carrier.setOnline(false); await W.elapse(2000, 500); B.carrier.setOnline(true);
    await rounds();
    await W.stop('B'); B = await reboot('B'); await W.until(async () => { await look(B); return B.svc.projectShared(rb); }, 'B shares after restart', 60_000);
    await rounds();
    expect(got).toEqual([]);
  }, 600_000);
});

describe('a project that stays shared while the run of syncing rises', () => {
  it('a computer that was away through a Stop and the switch back on still takes what was stored for it', async () => {
    const { A, B, ra, rb } = await pair();
    W.devs.B.carrier.setOnline(false);
    await A.svc.stopFolder(ra, true);
    await W.elapse(5_000, 500);
    await A.svc.syncAgain(ra);
    await W.elapse(5_000, 500);
    // B hears both at once: it never acts on the stop, and the project stays registered
    const po = B.svc.projectOwner as unknown as { reconcileNow: () => Promise<void> }; const real = po.reconcileNow; po.reconcileNow = async () => undefined;
    W.devs.B.carrier.setOnline(true); await W.elapse(30_000, 1_000); po.reconcileNow = real;
    for (let i = 0; i < 20; i++) { await look(A); await look(B); await W.elapse(30_000, 5_000); }
    W.devs.B.carrier.setOnline(false);
    write(ra, 'later.txt', 'made while B was off\n');
    for (let i = 0; i < 20; i++) { await A.svc.sharedProject(ra)?.pump(); await W.elapse(60_000, 5_000); }
    await W.stop('A');   // only what is stored can reach B
    W.devs.B.carrier.setOnline(true);
    await W.until(async () => { await B.svc.sharedProject(rb)?.pump(); return fs.existsSync(path.join(rb, 'later.txt')); }, 'the stored change arrives', 600_000, 30_000);
  }, 900_000);

  it('a switch-on that arrives while the stop is being carried out is still taken up', async () => {
    const { A, B, ra, rb } = await pair();
    let go!: () => void; const gate = new Promise<void>((r) => { go = r; }); let held = false;
    const drop = MeshProject.prototype.dropStored;
    vi.spyOn(MeshProject.prototype, 'dropStored').mockImplementation(async function (this: MeshProject) {
      if ((this as unknown as { root: string }).root.startsWith(fs.realpathSync(rb))) { held = true; await gate; }
      return drop.call(this);
    });
    await A.svc.stopFolder(ra, true);
    await W.until(() => stopped(B), 'B hears the stop', 60_000);
    const looking = look(B);
    await W.until(() => held, 'B is carrying the stop out', 60_000);
    await A.svc.syncAgain(ra);
    await W.until(async () => !(await stopped(B)), 'B hears the switch-on', 60_000);
    go(); await looking;
    await shared(A, B, ra, rb);
  }, 600_000);
});

describe('an update a device cannot take', () => {
  it.each(['"Try again" sends it at once', 'it has it some other way'])('is sent ever more rarely and said as "Sync problem" until %s', async (end) => {
    const { A, B, ra, rb } = await pair();
    const pa = A.svc.sharedProject(ra)!; const pb = B.svc.sharedProject(rb)!;
    const inbox = (pb as unknown as { inbox: { accept: (...a: unknown[]) => Promise<unknown> } }).inbox;
    const real = inbox.accept.bind(inbox);
    const { InboxRefusal } = await import('../../src/main/mesh/files/inbox');
    inbox.accept = async () => { throw new InboxRefusal('checksum' as never, 'cannot take it right now'); };
    const sends = vi.spyOn(pa as unknown as { sendBundle: (...a: unknown[]) => Promise<void> }, 'sendBundle');
    write(ra, 'second.txt', 'from A\n');
    const minutes = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) { await pa.pump(); await pb.pump(); await W.elapse(60_000, 5_000); } };
    const sentIn = async (n: number): Promise<number> => { const from = sends.mock.calls.length; await minutes(n); return sends.mock.calls.length - from; };
    const first = await sentIn(60);
    await minutes(120);
    const later = await sentIn(60);
    expect(later).toBeGreaterThan(0);   // never given up
    expect(later).toBeLessThan(first / 2);
    expect(A.svc.failingProjects().map((f) => f.folder)).toEqual([fs.realpathSync(ra)]);
    if (end === 'it has it some other way') {
      // what its hello says once a third device has given it the files: the same version as here
      await pa.onTip(B.svc.status().deviceId, { project: ID, tip: await pa.head(), count: 1, ack: false } as never);
      await pa.pump();
      expect(A.svc.failingProjects()).toEqual([]);
      return;
    }
    inbox.accept = real;
    const before = sends.mock.calls.length;
    await A.svc.retryProject(ra); await pa.pump();
    expect(sends.mock.calls.length).toBeGreaterThan(before);
    await W.until(async () => { await pa.pump(); await pb.pump(); return fs.existsSync(path.join(rb, 'second.txt')) && A.svc.failingProjects().length === 0; }, 'it arrives and the problem is gone', 600_000, 30_000);
  }, 900_000);
});
