// Why this device cannot run an automation that may run on several (mesh-runs.ts), in words for its run list; null when it can.
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { moveHost } from '../mesh/move-bridge';
import { detectClaude } from '../prerequisite-installer';
import type { StoredAutomation } from './automation-store';

export async function cannotRunHere(job: StoredAutomation): Promise<string | null> {
  const on = job.runsOn;
  if (!on) return 'No model is chosen for this automation.';
  if (on.runtime === 'claude') {
    if (!(await detectClaude()).installed) return 'Claude Code is not set up on this device.';
  } else {
    const app = moveHost();
    if (app?.nativeBinding && !(await app.nativeBinding(on.modelId, on.providerId))) return 'Its model is not set up on this device.';
  }
  for (const t of job.tools) {
    if (t.kind !== 'folder' || !t.exact) continue;
    const dir = t.exact === '~' ? os.homedir() : t.exact.startsWith('~/') ? path.join(os.homedir(), t.exact.slice(2)) : t.exact;
    if (path.isAbsolute(dir) && !(await fs.stat(dir).then((s) => s.isDirectory(), () => false))) return `The folder ${t.exact} is not on this device.`;
  }
  return null;
}
