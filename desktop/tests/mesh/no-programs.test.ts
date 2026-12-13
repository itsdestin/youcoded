// A device that cannot start programs (the iPhone): git is refused with a typed reason, never run and never a crash, and project files stay off with a recorded reason
// while the rest of the Mesh starts normally.
import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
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
  it('the default leaves project files on', async () => {
    W = serviceWorld(['A'], { files: true });
    const A = await W.boot('A');
    await A.svc.createSet();
    expect(A.svc.filesOffReason()).toBeNull();
  });
});
