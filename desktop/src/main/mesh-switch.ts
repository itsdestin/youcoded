// The switch itself, outside mesh/ on purpose: the app reads it at start to decide whether to load any of the Mesh.
// Imports nothing of main/mesh. mesh/config.ts hands these on and says how the switch works.
import fs from 'fs';
import path from 'path';
import { OFFICIAL_BUILD } from './official-build';

export interface MeshSwitchInput {
  /** The app's own data folder (app.getPath('userData')). The only place the file is looked for. */
  userData: string;
  env?: NodeJS.ProcessEnv;
  /** app.isPackaged. A packaged build ignores the environment variable and refuses test mode. */
  packaged?: boolean;
}
export interface MeshSwitch {
  on: boolean;
  testMode: boolean;
}

export const MESH_SWITCH_FILE = 'mesh-switch.json';
const OFF: MeshSwitch = { on: false, testMode: false };

async function fileSaysOn(userData: string): Promise<boolean> {
  try {
    const text = await fs.promises.readFile(path.join(userData, MESH_SWITCH_FILE), 'utf8');
    // Strictly `true`: "yes", 1 or a typo does not count (a switch that fails closed).
    return (JSON.parse(text) as { enabled?: unknown } | null)?.enabled === true;
  } catch {
    return false; // missing, unreadable or not JSON: off
  }
}

export async function meshSwitch(input: MeshSwitchInput): Promise<MeshSwitch> {
  const env = input.env ?? process.env;
  // WHY OFFICIAL_BUILD joins `packaged` (review finding 9): the headless boot (the phone's path) is never "packaged", so environment variables could
  // turn the mesh and test mode on there. The release workflows stamp OFFICIAL_BUILD = true into every shipped build (desktop, Android and iPhone),
  // so a release behaves as packaged on EVERY boot path; only an unstamped dev or test build can read the test variables.
  const packaged = input.packaged === true || OFFICIAL_BUILD;
  if (!input.userData) return OFF;
  const envOn = !packaged && env.YOUCODED_MESH === '1';
  const on = envOn || (await fileSaysOn(input.userData));
  if (!on) return OFF;
  return { on: true, testMode: !packaged && env.YOUCODED_MESH_TEST === '1' };
}

/** The single yes/no the rest of the code asks. */
export async function isMeshOn(input: MeshSwitchInput): Promise<boolean> {
  return (await meshSwitch(input)).on;
}

/** Load the Mesh at all? Switched on, or once in a set with other devices (they must hear it was switched off: mesh/automations-port.ts). */
export async function meshNeeded(input: MeshSwitchInput): Promise<boolean> {
  if ((await meshSwitch(input)).on) return true;
  return !!input.userData && fs.promises.access(path.join(input.userData, 'mesh', 'in-a-set')).then(() => true, () => false /* benign: never in a set */);
}
