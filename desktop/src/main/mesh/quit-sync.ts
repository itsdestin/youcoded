// At quit: have the finished replies and sent messages left this computer? Waits a moment for them, never longer than the limit, and answers
// whether the close window should say that some did not (Destin q5 Q-5, q13 S-1). A running reply is not waited for.
import path from 'node:path';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';

export interface QuitSyncPort {
  /** A person with one device is never told. */
  oneDevice(): boolean;
  /** Read what the chats on this computer have just written. */
  poke(): Promise<void>;
  /** Chat lines still waiting to reach the relay or another device. */
  waiting(): number;
  /** Project files are among what waits. */
  filesLeft?(): boolean;
  connected(): boolean;
  /** No relay keeps copies, no super-host, and no other device is on: every quit would say it. */
  nobodyToReach(): Promise<boolean>;
  dir: string;
}

/** How long a quit may wait for what is on its way. */
const QUIT_SYNC_WAIT_MS = 3_000;
/** Lines are queued a moment after they are read: "nothing waits" counts only twice in a row, this far apart. */
const SETTLE_MS = 150;
// WHY remembered: closing the last window waits (and may ask), then the quit that follows asks again here. Lines already waited out are not waited for twice; more lines than then are.
// Only for a few seconds: after that the person has gone on working, and what waits then is new.
const WAITED_OUT_MS = 15_000;
const waitedOut = new Map<string, { left: number; at: number }>();

export async function waitForSent(p: QuitSyncPort, limitMs = QUIT_SYNC_WAIT_MS): Promise<boolean> {
  if (p.oneDevice()) return true;
  const end = Date.now() + limitMs;
  const before = waitedOut.get(p.dir);
  const already = before && Date.now() - before.at < WAITED_OUT_MS ? before.left : 0;
  const nap = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
  await Promise.race([p.poke().catch((cause) => reportFailure({ what: 'read the chats once more before quitting', cause, where: 'mesh.quit-sync' })), nap(limitMs)]);
  for (let empty = 0; ;) {
    await nap(SETTLE_MS);
    const left = p.waiting();
    if (!left) { if (++empty >= 2) { waitedOut.delete(p.dir); return true; } continue; }
    empty = 0;
    // (offline: nothing is on its way, so there is nothing to wait for)
    if (!p.connected() || left <= already) return false;
    if (Date.now() >= end) { waitedOut.set(p.dir, { left, at: Date.now() }); return false; }
  }
}

/** True = the close window says "some chats may not have synced"; 'files' = "chats or files". With nobody to reach at all it is said once, and not again. */
export async function warnAtQuit(p: QuitSyncPort, limitMs?: number): Promise<boolean | 'files'> {
  if (await waitForSent(p, limitMs)) return false;
  const said = p.filesLeft?.() ? 'files' : true;
  if (!(await p.nobodyToReach())) return said;
  const told = path.join(p.dir, 'quit-warned.json');
  if (await readFileIfExists(told)) return false;
  await writeFileDurable(told, Buffer.from('{}'));
  return said;
}
