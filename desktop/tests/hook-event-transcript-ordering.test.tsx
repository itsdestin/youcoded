// @vitest-environment jsdom
//
// A permission ask for the NEXT tool call must never split the bubble of the sentence still streaming: hook events
// dispatch at once, while text deltas wait for the batcher's frame, so a placeholder tool group could land ahead of
// them. REAL App, reducer and batcher under a hand-stepped clock, so the race happens by construction.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// mountBusyApp's visibleId()/switchTo() read this probe's `visible` prop —
// without it every session reads as invisible (see busy-app-render-budget.test.tsx).
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});
vi.mock('../src/renderer/components/TerminalView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'terminal') };
});

import { mountBusyApp, FAKE_TIMERS, FRAME_MS, type BusyApp } from './helpers/busy-app';

// Importing App.tsx transforms the whole renderer graph — pay it once
// (test-suite-hygiene.md: a file's one-time cost is warmed in beforeAll under
// its own named budget, never inside the first test).
const WARM_IMPORT_BUDGET_MS = 120_000;
beforeAll(async () => { await import('../src/renderer/App'); }, WARM_IMPORT_BUDGET_MS);

let app: BusyApp;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  app = await mountBusyApp({ sessions: 1 });
});
afterEach(() => {
  expect(app?.crashes() ?? []).toEqual([]);
  vi.useRealTimers();
});

/** Rendered chat bubbles whose text mentions either streamed word. */
function bubblesWithReplyText(): string[] {
  return [...document.querySelectorAll('.assistant-bubble')]
    .map((el) => el.textContent ?? '')
    .filter((t) => t.includes('word') || t.includes('tail'));
}

describe('a permission ask arriving mid-stream', () => {
  it('does not split the in-progress reply into two bubbles', async () => {
    const id = app.visibleId();
    const reply = await app.beginReply(id);
    // One delta of the reply's single partId streams and flushes normally —
    // there is now one open text segment.
    await reply.words(1);
    // A second delta of the SAME partId is pushed but deliberately not
    // flushed: it sits in the transcript batcher's queue, exactly as a real
    // delta would while waiting for the next animation frame.
    reply.pushWord('tail');
        // The ask lands ahead of the queued delta unless the batch is flushed first.
    app.permissionRequest(id, 'req-1', 'mcp__google_calendar__create_event', { title: 'Team sync' });
    // Now let the queued delta's frame fire.
    await app.wait(FRAME_MS);

    const bubbles = bubblesWithReplyText();
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toContain('word tail');
  });
});
