// A device that cannot start programs (the iPhone): git is refused with a typed reason, never run and never a crash, and project files stay off with a recorded reason
// while the rest of the Mesh starts normally.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CarrierGit, CarrierProgramsRefused, carrierProgramsAllowed, setCarrierPrograms, installedGitVersion } from '../../src/main/mesh/files/git-run';
import { serviceWorld } from './service-world';

afterEach(() => { setCarrierPrograms(true); });

describe('no programs: git is refused cleanly', () => {
  it('CarrierGit rejects with the typed refusal and never spawns', async () => {
    setCarrierPrograms(false);
    const g = new CarrierGit({ gitDir: os.tmpdir(), cwd: os.tmpdir() });
    await expect(g.run(['--version'], { ok: true })).rejects.toBeInstanceOf(CarrierProgramsRefused);
    await expect(installedGitVersion()).rejects.toMatchObject({ code: 'cannot-run-programs' });
  });
  it('allowed again, git runs as before', async () => {
    setCarrierPrograms(true);
    expect(carrierProgramsAllowed()).toBe(true);
    expect(await installedGitVersion()).not.toBeNull();
  });
});

describe('no programs: the service', () => {
  let W: ReturnType<typeof serviceWorld>;
  afterEach(async () => { await W?.stopAll(); });
  it('starts, keeps project files off with a recorded reason, and puts git back at stop', async () => {
    W = serviceWorld(['A'], { files: true });
    const A = await W.boot('A', { canRunPrograms: false });
    await A.svc.createSet(); // WHY: project files start only once the device is in a set
    expect(A.svc.filesOffReason()).toBe('cannot-run-programs');
    expect(W.logs.some((l) => l.includes('files-off'))).toBe(true);
    expect(carrierProgramsAllowed()).toBe(false);
    await W.stopAll();
    expect(carrierProgramsAllowed()).toBe(true);
  });
  it('still names the other devices\' projects, with nothing to turn on', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'noprog-')); const folder = path.join(home, 'Garden'); fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'a.txt'), 'a\n');
    const A = await W.boot('A', { homeFolder: home }); await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await A.svc.shareFolder(folder);
    await W.stop('B');
    // (the switch is one per process: A's project is shared before B says it cannot run programs)
    const B2 = await W.boot('B', { canRunPrograms: false, homeFolder: os.homedir() });
    (B2.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    let rows: Awaited<ReturnType<typeof B2.svc.otherProjects>> = [];
    await W.until(async () => (rows = await B2.svc.otherProjects()).length === 1, 'the project is named', 120_000);
    expect(rows[0]).toMatchObject({ name: 'Garden', filesNotHere: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  it('the default leaves project files on', async () => {
    W = serviceWorld(['A'], { files: true });
    const A = await W.boot('A');
    await A.svc.createSet();
    expect(A.svc.filesOffReason()).toBeNull();
  });
});
