// Which computers run OUR llama.cpp build instead of the standard one, and what is remembered when it
// fails. The failure record is per version, so a new build of ours is tried again.
import * as fs from 'fs';
import * as path from 'path';
import { ENGINE_VERSION, OWN_ENGINE_VERSION, isOwnVersion, pickOwnAsset } from './engine-pin';
import type { EngineAsset } from './engine-pin';
import type { EngineBackend } from '../../shared/engine-types';
import type { EngineHardware } from '../models/gpu-detector';

/** Bad downloads (wrong checksum, gone from the server) before giving up on a version. A failure to
 *  START gives up at once; a network failure never counts. */
const DOWNLOAD_STRIKES = 2;
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 5 * 60_000;

export class OwnEngine {
  private crashes: number[] = [];
  /** Older builds of ours that failed in this run; only the pinned one is remembered on disk. */
  private failedOlder = new Set<string>();
  private hw: EngineHardware | null | undefined;
  private count: number | undefined;

  constructor(private engineRoot: string, private hardware: () => EngineHardware | null) {}

  /** Our build for this computer and backend, or null: the standard one is the choice. */
  asset(backend: EngineBackend): EngineAsset | null {
    // Read once: the chip cannot change while the app runs, and status() asks often.
    const hw = (this.hw ??= this.hardware());
    if (!hw) return null;
    const own = pickOwnAsset(hw.platform, hw.arch, backend, hw.gfxTarget);
    return own && this.failures() < DOWNLOAD_STRIKES ? own : null;
  }

  /** The version an install on `backend` should be at. */
  targetVersion(backend: EngineBackend): string {
    return this.asset(backend)?.version ?? ENGINE_VERSION;
  }

  /** How much an installed version is wanted; null = only if there is nothing better. An older build of
   *  ours outranks the standard pin, so it keeps serving while the newer one downloads. */
  rank(version: string): number | null {
    if (this.failedOlder.has(version)) return null;
    const own = this.asset('vulkan');
    if (own && version === own.version) return 0;
    if (own && isOwnVersion(version)) return 1;
    return version === ENGINE_VERSION ? 2 : null;
  }

  /** It would not start, or keeps crashing: leave this version alone. */
  block(version = OWN_ENGINE_VERSION): void {
    if (version === OWN_ENGINE_VERSION) this.write(DOWNLOAD_STRIKES);
    else this.failedOlder.add(version);
  }

  badDownload(): void { this.write(this.failures() + 1); }

  /** One model process died unexpectedly; true once that has happened too often. */
  noteCrash(now = Date.now()): boolean {
    this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    return this.crashes.length >= CRASH_LIMIT;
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
