// @vitest-environment jsdom
// With eight tabs open, everyday actions redraw only what the user can see. Mounts the REAL app shell on
// the workbench's fake backend (tests/helpers/busy-app.tsx), so a new surface is inside the budgets
// automatically. Renders are counted by a <Profiler> in each ChatView and TerminalView
// (busy-app-probes.tsx); the shell count is App.tsx's DEV counter. A zero could mean a blind probe, so the
// controls at the bottom prove the probes see renders.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});
vi.mock('../src/renderer/components/TerminalView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'terminal') };
});

// Named-component counters for the switching budgets (busy-app-probes.tsx: countProbe).
vi.mock('../src/renderer/components/SettingsPanel', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'SettingsPanel' }));
vi.mock('../src/renderer/components/CommandDrawer', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'CommandDrawer' }));
vi.mock('../src/renderer/components/SkillCard', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'SkillCard' }));
vi.mock('../src/renderer/components/development/BugReportPopup', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { BugReportPopup: 'BugReportPopup' }));
vi.mock('../src/renderer/components/SessionStrip', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'SessionStrip' }));
vi.mock('../src/renderer/components/HeaderBar', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'HeaderBar' }));
vi.mock('../src/renderer/components/StatusBar', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'StatusBar' }));
vi.mock('../src/renderer/components/InputBar', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { default: 'InputBar' }));
vi.mock('../src/renderer/components/ChatNoticeStrip', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { ChatNoticeStrip: 'ChatNoticeStrip' }));
vi.mock('../src/renderer/components/VoiceButton', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { VoiceButton: 'VoiceButton' }));
vi.mock('../src/renderer/components/ui/Tooltip', async (importOriginal) => (await import('./helpers/busy-app-probes')).countedModule(await importOriginal<any>(), { Tooltip: 'Tooltip' }));
vi.mock('../src/renderer/components/ui/Dialog', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, Dialog: (await import('./helpers/busy-app-probes')).dialogProbe(real.Dialog) };
});

import { act, fireEvent } from '@testing-library/react';
import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';
import { terminalWrites } from './helpers/busy-app-probes';

// ── The budgets. Change a number here only with a reason in the commit. ──────
const BUDGET = {
  /** Renders of the app shell (AppInner) per plain character typed. */
  shellPerKeystroke: 0,
  /** …per character typed after "/" (the command drawer is open). */
  shellPerSlashKeystroke: 0,
  /** …per streamed word after the first, in the visible tab. */
  shellPerStreamedWord: 0,
  /** Renders of a tab the event does not concern (hidden, not the one it happened in). */
  unrelatedTab: 0,
  /** Renders of a HIDDEN tab for a whole reply streamed into it — its structure
   *  may change (turn start, tool card, turn end), but never once per word. */
  hiddenTabWholeReply: 4,
  /** Renders of hidden-but-thinking tabs over 10 idle seconds. */
  hiddenThinkingTabPer10s: 0,
  /** Extra window/document listeners for opening 7 more tabs (keys+pointer, and everything else, each). */
  listenersFor7MoreTabs: 2,
};

const SESSIONS = 8;
const WORDS = 40;

// Importing App.tsx transforms the whole renderer graph — seconds on a
// loaded machine, and over the 30 s test budget on the Windows runner if the
// first test paid it. Paid once here instead (test-suite-hygiene.md).
const WARM_IMPORT_BUDGET_MS = 120_000;
// WHY the screens too: App loads these apart from itself. One arriving in real time, partway through opening the tabs or
// a measurement, adds its listeners and renders to whatever was being counted.
beforeAll(async () => {
  await import('../src/renderer/App');
  await Promise.all([
    import('../src/renderer/components/SettingsPanel'),
    import('../src/renderer/components/ResumeBrowser'),
    import('../src/renderer/components/project-view/ProjectView'),
    import('../src/renderer/components/pages/PagesView'),
    import('../src/renderer/components/pages/PageHost'),
    import('../src/renderer/components/game/GamePanel'),
    import('../src/renderer/components/marketplace/MarketplaceScreen'),
    import('../src/renderer/components/library/LibraryScreen'),
  ]);
}, WARM_IMPORT_BUDGET_MS);

let app: BusyApp;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  app = await mountBusyApp({ sessions: SESSIONS });
});
afterEach(() => {
  // No boundary tripped during the test: a crashed tab draws nothing, which
  // would meet every budget above.
  expect(app?.crashes() ?? []).toEqual([]);
  vi.useRealTimers();
});

/** A tab-by-tab map of zeros, for readable failure diffs. */
const zeros = (...except: string[]) => Object.fromEntries(app.sessionIds.filter((id) => !except.includes(id)).map((id) => [id, BUDGET.unrelatedTab]));

describe('eight tabs open: a reply streaming', () => {
  // TerminalView is memoised: the turn starting re-renders App once (allowed), not the other tabs' terminals.
  it('into a hidden tab redraws no other tab', async () => {
    const [visible, hidden] = app.sessionIds;
    const reply = await app.beginReply(hidden);
    await reply.words(WORDS / 2);
    await reply.tool();
    await reply.words(WORDS / 2);
    await reply.end();
    expect(app.otherTabRenders(hidden)).toEqual(zeros(hidden));
    expect(app.visibleId()).toBe(visible);
  });

  // A hidden ChatView reads useChatState with { paused: true } and holds its picture until shown
  // (chat-state-paused.test.tsx).
  it('into a hidden tab redraws that tab a few times, never once per word', async () => {
    const hidden = app.sessionIds[1];
    const reply = await app.beginReply(hidden);
    await reply.words(WORDS / 2);
    await reply.tool();
    await reply.words(WORDS / 2);
    await reply.end();
    expect(app.chatRenders(hidden) + app.terminalRenders(hidden)).toBeLessThanOrEqual(BUDGET.hiddenTabWholeReply);
  });

  // Met by: TerminalView is memoised (same cause as the first test).
  // Before (master): 2 renders in each of the 3 hidden Claude Code terminals. Now: 0.
  it('into the visible tab redraws no hidden tab', async () => {
    const visible = app.visibleId();
    const reply = await app.beginReply(visible);
    await reply.words(WORDS);
    await reply.end();
    expect(app.otherTabRenders(visible)).toEqual(zeros(visible));
  });

  it('word by word in the visible tab does not redraw the shell', async () => {
    const reply = await app.beginReply(app.visibleId());
    await reply.words(1); // the first word may change the shell (the turn opened)
    await app.resetCounts();
    await reply.words(WORDS - 1);
    expect(app.shellRenders()).toBe(BUDGET.shellPerStreamedWord * (WORDS - 1));
    await reply.end();
  });
});

describe('eight tabs open: the notice strip', () => {
  // With no notice showing, the strip above the message box listens to nothing, or every streamed word would
  // redraw that area.
  it('a streamed reply into the visible tab never redraws it while no notice is showing', async () => {
    const reply = await app.beginReply(app.visibleId());
    await reply.words(1);
    expect(app.namedRenders('ChatNoticeStrip')).toBeGreaterThan(0); // control: the probe can see the strip at all
    await app.resetCounts();
    await reply.words(WORDS - 1);
    expect(app.namedRenders('ChatNoticeStrip')).toBe(0);
    await reply.end();
  });
});

describe('eight tabs open: typing in the composer', () => {
  it('plain text redraws neither the shell nor any hidden tab', async () => {
    const visible = app.visibleId();
    for (const value of ['h', 'he', 'hel', 'hell', 'hello']) await app.type(value);
    expect(app.shellRenders()).toBe(BUDGET.shellPerKeystroke * 5);
    expect(app.otherTabRenders(visible)).toEqual(zeros(visible));
  });

  // Met by: the command drawer's filter lives in a small store only the drawer
  // reads, not in App state.
  // Before (master): "/" → 0 shell renders, then 1 per character (3 for "/a", "/ab", "/abc"). Now: 0.
  it('a slash command does not redraw the shell', async () => {
    await app.type('/');
    await app.resetCounts();
    for (const value of ['/a', '/ab', '/abc']) await app.type(value);
    expect(app.shellRenders()).toBe(BUDGET.shellPerSlashKeystroke * 3);
  });

  // The "/" opens the drawer through App; hidden terminals are kept out by TerminalView's memo and the slash
  // filter staying out of App state.
  it('a slash command redraws no hidden tab', async () => {
    const visible = app.visibleId();
    for (const value of ['/', '/a', '/ab', '/abc']) await app.type(value);
    expect(app.otherTabRenders(visible)).toEqual(zeros(visible));
  });
});

describe('eight tabs open: background events', () => {
  // Chats read the artifact store through narrow selectors, and TerminalView is memoised.
  it('a file written in a hidden tab redraws no other tab', async () => {
    const hidden = app.sessionIds[3];
    await app.writeFile(hidden, 'notes.md');
    await app.wait(3000); // the file list refresh is debounced
    // The event really reached the file list (else a zero proves nothing).
    expect(app.bridgeCalls).toContain('artifacts.listSession');
    expect(app.otherTabRenders(hidden)).toEqual(zeros(hidden));
  });

  it('terminal output for hidden tabs redraws nothing', async () => {
    const hiddenClaude = app.sessionIds.filter((_, i) => i % 2 === 0).slice(1);
    for (const id of hiddenClaude) for (let i = 0; i < 20; i++) app.ptyOutput(id, `line ${i} of ${id}\r\n`);
    await app.wait(500);
    // The bytes reached each hidden xterm (else a zero proves nothing).
    for (const id of hiddenClaude) expect(terminalWrites.join('')).toContain(`line 19 of ${id}`);
    expect(app.shellRenders()).toBe(0);
    expect(app.otherTabRenders()).toEqual(zeros());
  });

  // Met by: clocks read the on-screen context (state/on-screen-context.ts) and
  // stand still while their chat is hidden.
  // Before (master): 4 renders per hidden thinking tab per 10 s. Now: 0.
  it('hidden tabs that are thinking run no timer that redraws them', async () => {
    const hidden = [app.sessionIds[1], app.sessionIds[2]];
    for (const id of hidden) await app.beginReply(id);
    await app.wait(3000); // past the "just started" window
    // Keep setup's settling window separate from the measured one. Animation timers
    // and performance.now() now advance together, so a live hidden subscription is
    // exposed deterministically rather than mistaken for a one-off setup render.
    await app.resetCounts();
    await app.wait(10_000);
    await app.resetCounts();
    await app.wait(10_000);
    expect(Object.fromEntries(hidden.map((id) => [id, app.chatRenders(id) + app.terminalRenders(id)])))
      .toEqual(Object.fromEntries(hidden.map((id) => [id, BUDGET.hiddenThinkingTabPer10s])));
  });
});

describe('eight tabs open: switching tabs', () => {
  // Met by: TerminalView's memo. A switch re-renders App (allowed), which
  // re-rendered every Claude Code terminal.
  // Before (master): 1 render in each uninvolved Claude Code terminal per switch. Now: 0.
  it('redraws only the tab left and the tab opened', async () => {
    const [first, , , , , sixth] = app.sessionIds;
    await app.switchTo(sixth);
    expect(app.otherTabRenders(first, sixth)).toEqual(zeros(first, sixth));
    await app.resetCounts();
    await app.switchTo(first);
    expect(app.otherTabRenders(first, sixth)).toEqual(zeros(first, sixth));
  });
});

// A switch re-renders the shell (the current session is AppInner state); nothing it does not concern may
// follow.
describe('eight tabs open: one plain switch', () => {
  const SWITCH = {
    /** Everything that is closed: nothing of it is rebuilt by a switch. */
    closed: ['SettingsPanel', 'BugReportPopup', 'CommandDrawer', 'SkillCard', 'Dialog(closed)'],
    /** What a switch genuinely changes, at today's counts: a ratchet. */
    shell: 2,         // the selection, plus the provider-type hook settling on the new session
    sessionStrip: 3,  // the new active id, its repack, and the "arrival" window closing
    headerBar: 3,
    statusBar: 2,
    inputBar: 2,
  };
  const count = (n: string) => app.namedRenders(n);
  const snapshot = () => ({
    closed: Object.fromEntries(SWITCH.closed.map((n) => [n, count(n)])),
    shell: app.shellRenders(), sessionStrip: count('SessionStrip'), headerBar: count('HeaderBar'),
    statusBar: count('StatusBar'), inputBar: count('InputBar'),
    reads: app.stripLayoutReads(),
  });
  const EXPECTED = {
    closed: Object.fromEntries(SWITCH.closed.map((n) => [n, 0])),
    shell: SWITCH.shell, sessionStrip: SWITCH.sessionStrip, headerBar: SWITCH.headerBar,
    statusBar: SWITCH.statusBar, inputBar: SWITCH.inputBar,
    reads: { getComputedStyle: 0, getBoundingClientRect: 0 },
  };

  // memoWhileClosed on the closed screens, and SessionStrip's cached room (no getComputedStyle or repack on
  // a switch).
  it('rebuilds nothing that is closed and reads no layout in the strip', async () => {
    const [first, second] = app.sessionIds;
    await app.switchMeasured(second);
    expect(snapshot()).toEqual(EXPECTED);
    await app.switchMeasured(first);
    expect(snapshot()).toEqual(EXPECTED);
  });

  // The cost of the saving above must not be a stale surface: a panel that skipped renders while
  // closed has to open showing the CURRENT state, and its handlers must act on the CURRENT session.
  it('a drawer closed through several switches still opens on the current session', async () => {
    const [, second] = app.sessionIds;
    await app.switchTo(second);
    await app.switchTo(app.sessionIds[2]);
    const gear = document.querySelector('[data-session-strip]')?.ownerDocument
      .querySelector('path[d^="M10.325 4.317"]')?.closest('button');
    expect(gear, 'the settings button').toBeTruthy();
    const panel = () => document.querySelector('.settings-drawer')?.parentElement;
    // WHY wait: Settings loads its code on demand (App.tsx deferredScreen, 2026-10-22), so the closed panel appears a
    // moment after the app; asserting at once failed whenever that load had not finished yet.
    await vi.waitFor(() => expect(panel()).toBeTruthy());
    // WHY the backdrop, not a slide class: the drawer's backdrop takes clicks exactly while the drawer is open, so it
    // is the user-visible signal of open vs closed.
    const clickable = () => [...document.querySelectorAll<HTMLElement>('.layer-scrim[data-layer="1"]')].filter((el) => el.style.pointerEvents === 'auto');
    expect(clickable()).toHaveLength(0);
    await act(async () => { fireEvent.click(gear!); });
    await vi.waitFor(() => expect(clickable()).toHaveLength(1));
    expect(document.querySelector('.settings-drawer h2')?.textContent).toBe('Settings');
  });
});

describe('eight tabs open: global listeners', () => {
  /** Listeners gained between one tab and eight, per event type, for `types`. */
  const growth = (keep: (type: string) => boolean) => {
    const one = app.listenersAfterOpening[0];
    const all = app.listenersAfterOpening[SESSIONS - 1];
    const out: Record<string, number> = {};
    for (const type of new Set([...Object.keys(one), ...Object.keys(all)])) {
      const d = (all[type] ?? 0) - (one[type] ?? 0);
      if (keep(type) && d > 0) out[type] = d;
    }
    return out;
  };
  const total = (g: Record<string, number>) => Object.values(g).reduce((a, b) => a + b, 0);
  const INPUT = new Set(['keydown', 'keyup', 'pointerdown']);

  // Met by: ChatView's window key/pointer listeners attach only while visible.
  // Before (master): +7 keyup, +7 pointerdown, +14 keydown for 7 more tabs.
  it('for keys and pointer do not grow with the number of tabs', () => {
    expect(total(growth((t) => INPUT.has(t)))).toBeLessThanOrEqual(BUDGET.listenersFor7MoreTabs);
  });

  // All terminals share ONE window 'resize' listener (TerminalView.tsx onWindowResize).
  it('of every other kind do not grow with the number of tabs', () => {
    expect(total(growth((t) => !INPUT.has(t)))).toBeLessThanOrEqual(BUDGET.listenersFor7MoreTabs);
  });
});

// Controls: each proves a probe the budgets above rely on can see a render at
// all, so a zero above cannot be "passing" because the probe went blind.
describe('the probes see real work', () => {
  // One word arrives per 16 ms frame; streamed text redraws at most 30 times a second (transcript-batch.ts
  // STREAM_REDRAW_TARGET_HZ), so once the frame rate is learned the tab redraws on every 2nd frame.
  it('a reply streaming into the visible tab redraws that tab at least every other word', async () => {
    const visible = app.visibleId();
    const reply = await app.beginReply(visible);
    await reply.words(WORDS);
    await reply.end();
    expect(app.chatRenders(visible)).toBeGreaterThanOrEqual(WORDS / 2);
  });

  it('the visible thinking tab ticks its own timer', async () => {
    const visible = app.visibleId();
    await app.beginReply(visible);
    await app.wait(3000);
    await app.resetCounts();
    await app.wait(10_000);
    expect(app.chatRenders(visible)).toBeGreaterThan(0);
  });

  it('switching tabs redraws both tabs involved and the shell', async () => {
    const [first, second] = app.sessionIds;
    await app.switchTo(second);
    expect(app.chatRenders(first)).toBeGreaterThan(0);
    expect(app.chatRenders(second)).toBeGreaterThan(0);
    expect(app.shellRenders()).toBeGreaterThan(0);
    expect(app.listenersAfterOpening).toHaveLength(SESSIONS);
  });
});
