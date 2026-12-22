// desktop/src/main/sync-spaces/materialization-planner.ts
// PURE: from the synced registry and this device's state, decide what to reconcile and which
// spaces the engine runs.
import type { ProjectRegistryEntry } from './project-registry';
import type { SyncSpace } from './types';

export interface ReconcilePlan {
  toMaterialize: ProjectRegistryEntry[]; // active registry projects missing locally
  toStop: string[];                      // project names whose live space must detach
}

function spaceProjectName(s: SyncSpace): string {
  return s.id.startsWith('project:') ? s.id.slice('project:'.length) : '';
}

/** toMaterialize: active and not local (an existing local folder is never clobbered).
 *  toStop: stopped but still live here. */
export function planReconcile(
  registry: ProjectRegistryEntry[],
  localProjectNames: string[],
  liveSpaceNames: string[],
): ReconcilePlan {
  const local = new Set(localProjectNames);
  const live = new Set(liveSpaceNames);
  const seen = new Set<string>();
  const toMaterialize: ProjectRegistryEntry[] = [];
  const toStop: string[] = [];
  for (const e of registry) {
    if (seen.has(e.name)) continue;
    seen.add(e.name);
    if (e.state === 'stopped') {
      if (live.has(e.name)) toStop.push(e.name);
      continue;
    }
    if (!local.has(e.name)) toMaterialize.push(e);
  }
  return { toMaterialize, toStop };
}

/** The spaces to run: all but `stopped` projects. The single enforcement point: route every
 *  raw `roots.spaces()` add/sync/backup loop through it. */
export function activeManagedSpaces(
  registry: ProjectRegistryEntry[],
  spaces: SyncSpace[],
): SyncSpace[] {
  const stopped = new Set(registry.filter(e => e.state === 'stopped').map(e => e.name));
  return spaces.filter(s => s.kind !== 'project' || !stopped.has(spaceProjectName(s)));
}
