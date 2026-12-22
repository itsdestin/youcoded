import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicWriteSync } from './atomic-write';
import { readStoreFile } from './store-file';

// In ~/.claude/ so it survives reinstalls; holds prefs main needs before the renderer is ready.
let configPath = path.join(os.homedir(), '.claude', 'youcoded-performance.json');

// Tests only.
export function _setConfigPathForTesting(p: string) {
  configPath = p;
}

export interface PerformanceConfig {
  preferPowerSaving: boolean;
  // The whole parsed object, unknown keys included.
  raw: Record<string, unknown>;
}

// Synchronous on purpose: the Chromium GPU switch must be applied before the first window opens. A failure
// falls back to preferPowerSaving:false.
export function loadConfigSync(): PerformanceConfig {
  let raw: Record<string, unknown> = {};
  try {
    const text = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[performance-config] failed to read', configPath, err);
    }
  }
  const preferPowerSaving = raw.preferPowerSaving === true;
  return { preferPowerSaving, raw };
}

export function writeConfig(next: { preferPowerSaving: boolean }): void {
  // Merge over disk so a newer version's keys survive; an unreadable file throws rather than being replaced.
  const merged = { ...readStoreFile(configPath), preferPowerSaving: next.preferPowerSaving };
  atomicWriteSync(configPath, JSON.stringify(merged, null, 2));
}

// Filled once by main.ts at startup; kept here to avoid import cycles.

let cachedGpuList: string[] = [];
// The toggle is hidden on single-GPU systems.
let cachedMultiGpu = false;
// What Chromium got at launch; differs from the pref after a change ("restart required").
let appliedAtLaunch = false;

export function setAppliedAtLaunch(value: boolean) { appliedAtLaunch = value; }
export function getAppliedAtLaunch(): boolean { return appliedAtLaunch; }

export function setCachedGpu(list: string[]) {
  cachedGpuList = list;
  cachedMultiGpu = list.length > 1;
}

export function getCachedGpu(): { multiGpuDetected: boolean; gpuList: string[] } {
  return { multiGpuDetected: cachedMultiGpu, gpuList: cachedGpuList };
}
