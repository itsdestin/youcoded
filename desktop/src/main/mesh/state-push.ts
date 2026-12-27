// The one place `mesh:state-changed` is sent from, with the whole state, so no screen has to ask on a timer.
import { IPC } from '../../shared/backend-contract';
import type { MeshState } from '../../shared/mesh-devices-types';
import { reportFailure } from '../report-failure';
import { activeMeshUi, meshOffState, pushToWindows } from './active';
import { trailingThrottle } from './trailing-throttle';

const EVERY_MS = 1000;
// WHY a slow look as well: some facts change with no event (the clock gap, the GitHub backup, "not reachable for an hour"). A pairing moves on its own, so it is looked at closely.
const LOOK_MS = 5000;

let page: ((state: MeshState) => void) | null = null;
/** A backend with no windows (the phone) tells its own screen through this. */
export const setMeshStatePage = (fn: ((state: MeshState) => void) | null): void => { page = fn; };

let last: string | null = null;
let turn = 0;
// (times that only grow are compared by the minute, or every look would be a "change")
const sameness = (s: MeshState): string => JSON.stringify(s, (k, v) => ((k === 'unreachableMs' || k === 'lastSeenMs') && typeof v === 'number' ? Math.floor(v / 60_000) : v));

async function sendIfChanged(): Promise<void> {
  const mine = ++turn;
  try {
    const state = await (activeMeshUi()?.state() ?? meshOffState());
    if (mine !== turn) return; // a newer read is on its way
    const key = sameness(state);
    if (key === last) return;
    last = key;
    pushToWindows(IPC.MESH_STATE_CHANGED, state);
    page?.(state);
  } catch (cause) { void reportFailure({ what: 'tell the screens what changed about your devices (they are told at the next change)', cause, where: 'mesh.state-push' }); }
}

const throttle = trailingThrottle(() => { void sendIfChanged(); }, EVERY_MS);
export const meshStateChanged = (): void => throttle.call();

/** Returns the stop. `pairing`: a device is being added or this one is joining. */
export function watchMeshState(pairing: () => boolean): () => void {
  let waited = 0;
  const t = setInterval(() => { waited += EVERY_MS; if (waited < LOOK_MS && !pairing()) return; waited = 0; meshStateChanged(); }, EVERY_MS);
  t.unref?.();
  return () => { clearInterval(t); throttle.cancel(); };
}
