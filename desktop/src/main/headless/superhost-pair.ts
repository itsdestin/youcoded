// Pairing a device that has no screen (design 5.10), on top of the existing pairing flow. The headless box is the NEW device: a person opens
// Devices -> Add device on a device WITH a screen, which shows the typed code; they type that code here. The matching number appears on
// BOTH devices; the person approves on the screen device ("Add this device?") and then confirms the number here too. A yes here adds nothing by itself: the
// host (a set member) decides, so a code read over a shoulder still cannot add this box without the person at the screen.
//
// Input and output are injected so a terminal, a test, or a later browser view can drive it. Nothing printed contains more than the matching number
// (which must be shown) and fixed phrases; the typed code is never echoed.
import type { PairTarget } from './superhost-control';

/** The joining engine's failure words as the sentences the Devices screen shows for them (mesh-words.ts failureWords; a test holds them equal). */
export const WHY_NOT_PAIRED: Record<string, string> = {
  closed: 'The other device closed that code. Make a new one there.',
  rejected: 'The other device did not accept that code. Check it and try again.',
  declined: 'The other device did not pair this device.',
  'declined-here': 'You cancelled. Nothing was paired.',
  busy: 'The other device is busy with another pairing. Try again in a moment.',
  'meeting-ended': 'The other device ended the pairing before it finished.',
};

export interface PairIo {
  /** One line typed by the person, or null when input ended. */
  readLine(prompt: string): Promise<string | null>;
  print(line: string): void;
  sleep(ms: number): Promise<void>;
}
export type PairResult = 'paired' | 'failed' | 'cancelled' | 'already-in-a-set';

const MAX_CODE_TRIES = 3;
const POLL_MS = 500;
const GIVE_UP_MS = 6 * 60_000; // longer than a code's life (5 minutes): a person who never approves is not waited for forever

export async function pairWithoutScreen(t: PairTarget, io: PairIo, o: { giveUpMs?: number; pollMs?: number } = {}): Promise<PairResult> {
  // WHY `alone`: a fresh box is already its own set of one, and typing a code joins it to the other device's set; only a box with other devices in its set is "already in a set"
  const first = await t.status();
  if (first.inSet && !first.alone) { io.print('This device is already in a set. Nothing to do.'); return 'already-in-a-set'; }
  if (first.canPair === false) { io.print("This version of YouCoded can't pair devices yet."); return 'failed'; }
  io.print('On a device with a screen: open Settings > Devices > Add a device, and keep that screen open.');
  let started = false;
  for (let i = 0; i < MAX_CODE_TRIES && !started; i++) {
    const code = await io.readLine('Type the code it shows: ');
    if (code === null || code.trim() === '') { io.print('Cancelled.'); return 'cancelled'; }
    const r = await t.join(code.trim());
    if (r.ok) started = true;
    else if (r.error === 'invalid-code') io.print('That code does not look right. Check it and try again.');
    else if (r.error === 'already-in-a-set') { io.print('This device is already in a set.'); return 'already-in-a-set'; }
    else { io.print('Could not reach the other device. Check that it is online and the code is still showing.'); return 'failed'; }
  }
  if (!started) { io.print('Too many wrong codes. Start again.'); return 'failed'; }
  let shown = false; let asked = false; let waited = 0;
  const poll = o.pollMs ?? POLL_MS; const limit = o.giveUpMs ?? GIVE_UP_MS;
  for (;;) {
    const s = await t.joinStatus();
    if (s.sas && !shown) { shown = true; io.print(`Matching number: ${s.sas}`); io.print('Only approve on the other device if it shows the SAME number.'); }
    // WHY asked here too (owner's decision 2026-12-22): the new device also confirms the number, after the other device's person said yes
    if (s.stage === 'await-agree' && !asked) {
      asked = true;
      const a = await io.readLine(`Pair ${s.hostName ?? 'this device'}? It should show this number: ${s.sas}. Type yes: `);
      const yes = a?.trim().toLowerCase() === 'yes';
      await t.joinDecide(yes);
      if (!yes) { io.print('Cancelled.'); return 'cancelled'; }
    }
    if (s.done) { io.print('Added. This device now keeps your chats current.'); return 'paired'; }
    if (s.failed) { io.print(WHY_NOT_PAIRED[s.failed] ?? 'Pairing did not finish.'); io.print('To try again, choose Add a device on the other device, then run this again.'); return 'failed'; }
    if (waited >= limit) { io.print('Timed out waiting for approval. Start again.'); return 'failed'; }
    await io.sleep(poll); waited += poll;
  }
}
