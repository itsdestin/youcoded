// Which computers run OUR llama.cpp build instead of the standard one, and what is remembered when it
// fails. The failure record is per version, so a new build of ours is tried again.
import * as fs from 'fs';
import * as path from 'path';
import { ENGINE_VERSION, OWN_ENGINE_VERSION, isOwnVersion, pickOwnAsset } from './engine-pin';
import type { EngineAsset } from './engine-pin';
import type { EngineBackend } from '../../shared/engine-types';
import type { EngineHardware } from '../models/gpu-detector';

/** Doubtful failures (a bad download, a start that only took too long) before giving up on a version.
 *  A network failure never counts. */
const STRIKES = 2;
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 5 * 60_000;

export class OwnEngine {
  private crashes: number[] = [];
  /** Versions of ours not used in this run; only the pinned one's failures are remembered on disk. */
  private aside = new Set<string>();
  private hw: EngineHardware | null | undefined;
  private count: number | undefined;

  constructor(private engineRoot: string, private hardware: () => EngineHardware | null) {}

  /** Our build for this computer and backend, or null: the standard one is the choice. */
  asset(backend: EngineBackend): EngineAsset | null {
    // Read once: the chip cannot change while the app runs, and status() asks often.
    const hw = (this.hw ??= this.hardware());
    if (!hw) return null;
    const own = pickOwnAsset(hw.platform, hw.arch, backend, hw.gfxTarget);
    return own && !this.aside.has(own.version!) && this.failures() < STRIKES ? own : null;
  }

  /** The version an install on `backend` should be at. */
  targetVersion(backend: EngineBackend): string {
    return this.asset(backend)?.version ?? ENGINE_VERSION;
  }

  /** How much an installed version is wanted; null = only if there is nothing better. An older build of
   *  ours outranks the standard pin, so it keeps serving while the newer one downloads. */
  rank(version: string): number | null {
    if (this.aside.has(version)) return null;
    const own = this.asset('vulkan');
    if (own && version === own.version) return 0;
    if (own && isOwnVersion(version)) return 1;
    return version === ENGINE_VERSION ? 2 : null;
  }

  /** Out of the running while the standard engine is tried in its place; takeBack() undoes it. */
  setAside(version: string): void { this.aside.add(version); }
  takeBack(version: string): void { this.aside.delete(version); }

  /** The standard engine works where this version did not: leave it alone. `doubtful` counts one strike. */
  giveUp(version: string, doubtful = false): void {
    this.aside.add(version);
    if (version === OWN_ENGINE_VERSION) this.write(doubtful ? this.failures() + 1 : STRIKES);
  }

  badDownload(): void { this.write(this.failures() + 1); }

  /** Has the system killed a program for lack of memory since the last call? A model or engine that died
   *  then did not crash. */
  memoryKill(): boolean {
    let now = this.oomKills;
    try { now = Number(/^oom_kill (\d+)$/m.exec(fs.readFileSync('/proc/vmstat', 'utf8'))?.[1] ?? now); } catch { /* benign: no such counter here */ }
    const grew = now > this.oomKills && this.oomKills >= 0;
    this.oomKills = now;
    return grew;
  }
  private oomKills = -1;

  /** One model process died unexpectedly; true once that has happened too often. */
  noteCrash(now = Date.now()): boolean {
    this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    if (this.crashes.length < CRASH_LIMIT) return false;
    this.crashes = [];
    return true;
  }

  private file(): string { return path.join(this.engineRoot, 'own-engine-failures.json'); }

  /** Read once and kept: status() asks often, and only this process writes the file. */
  private failures(): number {
    if (this.count !== undefined) return this.count;
    try {
      const j = JSON.parse(fs.readFileSync(this.file(), 'utf8'));
      return (this.count = j?.version === OWN_ENGINE_VERSION && typeof j.count === 'number' ? j.count : 0);
    } catch { return (this.count = 0); }  // benign: no record yet
  }

  private write(count: number): void {
    this.count = count;
    try {
      fs.mkdirSync(this.engineRoot, { recursive: true });
      fs.writeFileSync(this.file(), JSON.stringify({ version: OWN_ENGINE_VERSION, count }));
    } catch { /* benign: losing the record only means one more try */ }
  }
}
