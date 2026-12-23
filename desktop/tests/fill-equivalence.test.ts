// The ONE fill path (session:open) against tests/fixtures/fill-golden.json: for every scripted session, what a
// window that watched from the start showed (`truth`) and what a torn-off window showed after its own fill
// (`window`). The new path must show `truth`, with any gap in the old torn-off window named here.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SCENARIOS, runScenario, screenOf, applyPush, newState } from './helpers/fill-scenarios';
import { fillNew, norm } from './helpers/fill-harness';

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'fill-golden.json'), 'utf8')) as Record<string, { truth: any; phone: any; window: any }>;

/** Scenarios where the old torn-off window fell short of the watching window, and what it lacked. */
const OLD_WINDOW_FELL_SHORT: Record<string, string> = {
  'cc: tool run, an ask raised before anyone connected, still open': 'a Claude Code ask raised before the window opened came back as a running tool with no buttons and the turn idle',
  'native: compaction summary lands mid-conversation': 'the "Compacted" divider (a live-only line) was missing',
  'native: a provider error ends the turn': 'the provider-error banner was missing',
  'native: a turn parked by a stall (the stalled card)': 'the stalled card was missing and the turn looked idle',
  'native: connected mid-answer (the text so far exists only in memory) with a tool waiting on an ask': 'the turn looked idle (the ask itself was restored)',
  'native: connected mid-answer, text still streaming': 'the answer so far (only in memory) was missing and the turn looked idle',
};

describe('a screen filled through session:open shows what the old paths showed', () => {
  for (const sc of SCENARIOS) {
    it(sc.name, async () => {
      const run = await runScenario(sc);
      try {
        const g = golden[sc.name];
        const { state, reply } = await fillNew(sc, run);
        expect(reply.ok).toBe(true);
        const got = norm(screenOf(state));
        // The target: what a screen that watched the whole session shows (the old phone's snapshot was a copy of exactly this).
        const expected = norm(g.phone);
        const restoredCcBoundary = sc.name === 'cc: compaction in the middle';
        if (restoredCcBoundary) {
          // Deliberate departure: the old paths lost genuine saved CC compactions.
          // Keep the historical golden unchanged; the command now proves its boundary.
          expected.timeline = [...expected.timeline];
          expected.timeline.splice(expected.timeline.indexOf('user: after compaction'), 0, 'marker: Conversation summarized');
        }
        if (sc.name === 'native: a provider error ends the turn') {
          // Deliberate departure from the golden: the half reply is marked Interrupted, on a watching screen and a filled one alike.
          expected.timeline = expected.timeline.map((l: string) => (l === 'assistant: text(Starting)' ? `${l} [stop=interrupted]` : l));
          expect(norm(screenOf(run.pushes.reduce(applyPush, newState())))!.timeline).toEqual(expected.timeline);
        }
        expect(got).toEqual(expected);
        // And the old torn-off window: equal wherever it was complete; where it was not, the gap is named (and the new path is the better one).
        if (restoredCcBoundary) expect(norm(g.window)).not.toEqual(expected);
        else if (OLD_WINDOW_FELL_SHORT[sc.name]) expect(norm(g.window), `the old window was expected to fall short: ${OLD_WINDOW_FELL_SHORT[sc.name]}`).not.toEqual(norm(g.phone));
        else expect(got).toEqual(norm(g.window));
      } finally { run.cleanup(); }
    });
  }
});
