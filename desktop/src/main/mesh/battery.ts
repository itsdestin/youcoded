// Battery exemption on the phone (DECISIONS §2: "plus an opt-in battery-exemption setting"). Android may stop the app's background work to save power;
// an exempt app keeps running while the screen is off, so a chat the phone runs keeps going and a paired device still finds it.
//
// WHY here and not in Kotlin alone: the screens talk to the backend, and only the phone app can ask Android. The backend asks the app over the host
// bridge (headless/host-bridge.ts); on a computer there is no host, so the answer is "not available" and nothing is asked.
//
// The one-time "asks once after pairing" memory (`batteryAskShown`) lives in a small file beside the Mesh switch, not in a chat or the roster:
// it is only about this device's screen and must survive a restart.
import fs from 'fs';
import path from 'path';
import { writeFileDurable } from './fs-durable';

export interface BatteryHost { has(): boolean; call(method: string, params?: Record<string, unknown>): Promise<unknown> }
export interface BatteryStatus { available: boolean; on: boolean }

/** Is this phone exempt? `available: false` on a computer (or when the app cannot say): the screen then shows nothing. Never throws. */
export async function batteryStatus(host: BatteryHost): Promise<BatteryStatus> {
  if (!host.has()) return { available: false, on: false };
  try { return { available: true, on: (await host.call('batteryExemption')) === true }; }
  catch { return { available: false, on: false }; /* benign: the app did not answer; the screen shows no row rather than a wrong state */ }
}
/** Open Android's own question ("Allow YouCoded to run in the background?"). The answer is not returned here: the screen asks `batteryStatus` again when the person comes back. */
export async function batteryRequest(host: BatteryHost): Promise<{ ok: boolean }> {
  if (!host.has()) return { ok: false };
  try { await host.call('batteryExemptionRequest'); return { ok: true }; }
  catch { return { ok: false }; /* benign: the app could not open the question (not on screen); nothing changed */ }
}

const ASK_FILE = 'mesh-battery-ask.json';
/** Has the one-time "keep this phone running?" question been shown? Missing or unreadable reads as "not yet". */
export async function readBatteryAskShown(userData: string): Promise<boolean> {
  try { return (JSON.parse(await fs.promises.readFile(path.join(userData, ASK_FILE), 'utf8')) as { shown?: unknown })?.shown === true; }
  catch { return false; /* benign: no file yet = never shown */ }
}
export async function writeBatteryAskShown(userData: string, shown: boolean): Promise<void> {
  await writeFileDurable(path.join(userData, ASK_FILE), Buffer.from(JSON.stringify({ shown })), 0o600);
}
