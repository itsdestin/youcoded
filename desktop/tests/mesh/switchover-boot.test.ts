// OLD AND NEW SYNC NEVER RUN SIDE BY SIDE: the real start-up (decideSwitchover, then startMeshIfEnabled) is walked through every saved phase, killed at every save, and run on a device
// that never used GitHub sync, one that does, and one with the Mesh switch off.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeshService } from '../../src/main/mesh/service';
import { startMeshIfEnabled } from '../../src/main/mesh/boot-hook';
import { activeMeshUi, meshOffState, setMeshStartFailed, setSwitchBlocked } from '../../src/main/mesh/active';
import { decideSwitchover, forgetSwitchoverDecisions } from '../../src/main/mesh/switchover/boot';
import { FileSwitchStorage, SwitchDriver } from '../../src/main/mesh/switchover/driver';
import { flagsFor, type Phase, type SwitchEvent } from '../../src/main/mesh/switchover/machine';
import { isOldChatSyncOff, setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { setOldSyncPullOff } from '../../src/main/sync-spaces/service';
import { fakeSafeStorage, tmp } from './helpers';

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let home = '';
beforeEach(() => { home = tmp('home-'); process.env.HOME = home; process.env.USERPROFILE = home; expect(os.homedir()).toBe(home); forgetSwitchoverDecisions(); });
afterEach(async () => {
  vi.restoreAllMocks(); setMeshStartFailed(false); setSwitchBlocked(null); setOldChatSyncOff(false); await setOldSyncPullOff(false);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});
const switchOn = (d: string): void => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'mesh-switch.json'), '{"enabled":true}'); };
const phaseDir = (d: string): string => path.join(d, 'mesh', 'switchover');
const githubSyncOn = (): void => { const f = path.join(home, '.claude', 'toolkit-state', 'sync-spaces.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ enabled: true, remotes: {} })); };
const savedPhase = async (d: string): Promise<Phase | null> => (await new FileSwitchStorage(phaseDir(d)).load()).state?.phase ?? null;
/** Put the device in a saved phase by walking the real machine with do-nothing effects. */
async function seed(d: string, events: SwitchEvent[]): Promise<void> {
  const drv = new SwitchDriver(new FileSwitchStorage(phaseDir(d)), { run: async (a) => (a === 'run-last-sync' || a === 'run-import' || a === 'export-store-to-old' ? { ok: true as const } : undefined) });
  await drv.load(); for (const e of events) await drv.begin(e);
}
const boot = (d: string) => startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
const meshRuns = (): boolean => activeMeshUi() !== null;

// WHY a named budget and not the 30 s default: honest work, a long chain of real disk operations with nothing to wait on (3 s; a real start that imports 40 chats with the
// computer at load 60), but past its old limit inside the full run (2026-12-22), which piles many test workers on top of that. Only a hang should reach it.
const BOOT_WITH_CHATS_BUDGET_MS = 180_000;
describe('the switch-over start-up', () => {
  it('with the Mesh switch off, nothing is read but the one file, nothing is written, and old sync is left exactly as it was', async () => {
    const d = tmp('profile-');
    const before = fs.readdirSync(d);
    expect(await decideSwitchover({ userData: d })).toMatchObject({ gate: false, oldTwoWay: true, mesh: false, block: null });
    expect(await boot(d)).toBeNull();
    expect(fs.readdirSync(d)).toEqual(before);
    expect(isOldChatSyncOff()).toBe(false); expect(meshOffState()).toEqual({ on: false });
  });

  it('a device that never used GitHub sync goes old to Mesh with no step in the way, and old sync is off once the Mesh runs', async () => {
    const d = tmp('profile-'); switchOn(d);
    const h = await boot(d);
    try {
      expect(h).not.toBeNull(); expect(meshRuns()).toBe(true); expect(isOldChatSyncOff()).toBe(true);
      expect(['importing', 'mesh']).toContain(await savedPhase(d));
      expect(meshOffState()).toEqual({ on: false });
    } finally { await h?.stop(); }
  });

  it('a device with GitHub sync on is no longer refused: it begins the switch, and when its last sync cannot finish it stays on old sync and says so', async () => {
    const d = tmp('profile-'); switchOn(d); githubSyncOn();   // GitHub sync is on but its engine is not running here, so the last sync cannot reach GitHub
    const dec = await decideSwitchover({ userData: d });
    expect(dec.block).toBeNull(); expect(dec.oldTwoWay).toBe(true);
    expect(await boot(d)).toBeNull();
    expect(meshRuns()).toBe(false); expect(isOldChatSyncOff()).toBe(false);
    expect(meshOffState()).toEqual({ on: true, switchBlocked: 'last-sync-failed' });
    expect(await savedPhase(d)).toBe('old');                    // back on old sync, with the failure kept for the next try
  });

  it('the trial start and the real start log no failure for the work a stop cuts short', async () => {
    const reported = vi.spyOn(await import('../../src/main/report-failure'), 'reportFailure');
    const logged = vi.spyOn(await import('../../src/main/logger'), 'log');
    const d = tmp('profile-'); switchOn(d);
    const projects = path.join(home, '.claude', 'projects', '-p'); fs.mkdirSync(projects, { recursive: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(projects, `0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b${String(i).padStart(4, '0')}.jsonl`), '{"type":"user","message":{"role":"user","content":"hi"},"sessionId":"s","cwd":"/x","uuid":"u","timestamp":"2026-01-01T00:00:00Z"}\n');   // a profile that already has chats
    const h = await boot(d);
    try { expect(h).not.toBeNull(); await new Promise<void>((r) => setImmediate(r)); } finally { await h?.stop(); }
    const lines = logged.mock.calls.map((c) => String(c[2]));
    expect(lines.filter((l) => l === 'host-duty-failed' || l === 'control-step-failed')).toEqual([]);
    expect(reported.mock.calls.filter(([r]) => ['mesh.service', 'mesh.roster'].includes(String((r as { where?: string }).where)))).toEqual([]);
  }, BOOT_WITH_CHATS_BUDGET_MS);

  it('a Mesh that cannot start on a device still on old sync saves nothing and leaves old sync running', async () => {
    const d = tmp('profile-'); switchOn(d);
    vi.spyOn(MeshService.prototype, 'start').mockRejectedValue(new Error('no'));
    expect(await boot(d)).toBeNull();
    expect(await savedPhase(d)).toBeNull(); expect(isOldChatSyncOff()).toBe(false);
    expect(meshOffState()).toEqual({ on: true, startFailed: true });
  });

  it('an unreadable saved phase starts neither sync and says so', async () => {
    const d = tmp('profile-'); switchOn(d);
    fs.mkdirSync(phaseDir(d), { recursive: true });
    fs.writeFileSync(path.join(phaseDir(d), 'state.json'), 'garbage'); fs.writeFileSync(path.join(phaseDir(d), 'state.copy.json'), 'garbage');
    expect(await boot(d)).toBeNull();
    expect(meshRuns()).toBe(false); expect(isOldChatSyncOff()).toBe(true);
    expect(meshOffState()).toEqual({ on: true, switchBlocked: 'phase-unreadable' });
  });

  it('a phase file that fails to read once is read again and the start goes on', async () => {
    const d = tmp('profile-'); switchOn(d); await seed(d, [{ type: 'update-arrived' }]);
    const real = FileSwitchStorage.prototype.load; let n = 0;
    vi.spyOn(FileSwitchStorage.prototype, 'load').mockImplementation(async function (this: FileSwitchStorage) { if (++n === 1) return { state: null, problem: 'EIO' }; return real.call(this); });
    const h = await boot(d);
    try { expect(h).not.toBeNull(); expect(meshOffState()).toEqual({ on: false }); } finally { await h?.stop(); }
  });

  const WALK: Array<[string, SwitchEvent[]]> = [
    ['old', []], ['finishing-old', [{ type: 'update-arrived' }]], ['old-stopped', [{ type: 'update-arrived' }, { type: 'last-sync-ok' }]],
    ['importing', [{ type: 'update-arrived' }, { type: 'last-sync-ok' }, { type: 'old-off-confirmed' }]],
    ['mesh', [{ type: 'update-arrived' }, { type: 'last-sync-ok' }, { type: 'old-off-confirmed' }, { type: 'import-done' }]],
    ['rolling-back', [{ type: 'update-arrived' }, { type: 'last-sync-ok' }, { type: 'old-off-confirmed' }, { type: 'import-done' }, { type: 'rollback' }]],
    ['rolled-back', [{ type: 'update-arrived' }, { type: 'last-sync-ok' }, { type: 'old-off-confirmed' }, { type: 'import-done' }, { type: 'rollback' }, { type: 'export-done' }]],
  ];
  for (const [name, events] of WALK) {
    it(`started from the saved phase ${name}, at most one side runs and it is the side the phase allows`, async () => {
      const d = tmp('profile-'); switchOn(d); await seed(d, events);
      const before = await savedPhase(d); expect(before ?? 'old').toBe(name);
      const h = await boot(d);
      try {
        const oldRuns = !isOldChatSyncOff();
        expect(oldRuns && meshRuns()).toBe(false);
        const after = await savedPhase(d) as Phase;
        const f = flagsFor(after);
        expect(meshRuns()).toBe(f.mesh); expect(oldRuns).toBe(f.oldTwoWay);
      } finally { await h?.stop(); }
    });
  }

  it('killed at every save of the walk from a fresh device, the next start-up never runs both and ends in the Mesh', async () => {
    for (let kill = 1; kill <= 6; kill++) {
      forgetSwitchoverDecisions(); setOldChatSyncOff(false);
      const d = tmp('profile-'); switchOn(d);
      let n = 0; const real = FileSwitchStorage.prototype.save;
      const spy = vi.spyOn(FileSwitchStorage.prototype, 'save').mockImplementation(async function (this: FileSwitchStorage, s) { if (++n === kill) throw new Error('killed'); return real.call(this, s); });
      const h1 = await boot(d).catch(() => null); await h1?.stop();
      spy.mockRestore(); forgetSwitchoverDecisions(); setSwitchBlocked(null); setMeshStartFailed(false);
      const h2 = await boot(d);
      try {
        expect(!isOldChatSyncOff() && meshRuns()).toBe(false);
        expect(await savedPhase(d)).toMatch(/^(importing|mesh)$/); expect(meshRuns()).toBe(true);
      } finally { await h2?.stop(); }
    }
  }, 120_000);
});
