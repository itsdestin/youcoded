// Leaf module: the slug repair's state file and the fork-hold reader. It must not import
// slug-repair.ts or ./service, which would create a cycle.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicWriteSync } from '../atomic-write';

// A held fork's id and the paths its finding named. Paths tell "the user resolved it" (a path is
// gone) from "this run's scan never reached the pair", which must NOT release the hold.
export interface SurfacedFork {
  id: string;
  paths: string[];
}
export interface RepairState {
  v: 1;
  deferred: Record<string, number>;
  // True forks left on disk for the user; see heldForkIds.
  surfacedForks: SurfacedFork[];
}

export function defaultStateFile(homeDir: string = os.homedir()): string {
  // Test-only env var, so tests never read the developer's real state file.
  if (process.env.YOUCODED_SLUG_REPAIR_STATE) return process.env.YOUCODED_SLUG_REPAIR_STATE;
  return path.join(homeDir, '.youcoded', 'slug-repair-state.json');
}

// Tolerates the older bare-id-string shape; unrecognized entries are dropped.
function normalizeSurfacedFork(entry: unknown): SurfacedFork | null {
  if (typeof entry === 'string') return { id: entry, paths: [] };
  if (entry && typeof entry === 'object') {
    const e = entry as { id?: unknown; paths?: unknown };
    if (typeof e.id === 'string') {
      const paths = Array.isArray(e.paths) ? e.paths.filter((p): p is string => typeof p === 'string') : [];
      return { id: e.id, paths };
    }
  }
  return null;
}

/** Reads the state file, normalizing missing, corrupt and older shapes. */
export function readState(stateFile?: string): RepairState {
  const file = stateFile ?? defaultStateFile();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { deferred?: Record<string, number>; surfacedForks?: unknown };
    const surfacedForks = Array.isArray(raw.surfacedForks)
      ? raw.surfacedForks.map(normalizeSurfacedFork).filter((f): f is SurfacedFork => f !== null)
      : [];
    return {
      v: 1,
      deferred: raw.deferred ?? {},
      surfacedForks,
    };
  } catch {
    return { v: 1, deferred: {}, surfacedForks: [] };
  }
}

export function writeState(state: RepairState, stateFile?: string): void {
  const file = stateFile ?? defaultStateFile();
  // Never in place: a torn file reads as "nothing held", and the mirrors then overwrite a fork.
  atomicWriteSync(file, JSON.stringify(state));
}

/** WHY: mirrors are grow-only by SIZE, and in a fork the larger copy is not a superset, so a held
 *  session is frozen in BOTH directions until a human resolves it; otherwise the smaller copy is
 *  overwritten. Missing or corrupt state means nothing held. */
export function heldForkIds(stateFile?: string): Set<string> {
  return new Set(readState(stateFile).surfacedForks.map((f) => f.id));
}
