// The computer's reading of each Claude Code terminal (stuck check and cards), proved against real captures:
// the same bytes through the renderer's registry and the headless copy must give the same screen text,
// stuck decision and card at every step. The decision logic is kept below as a reference, so a shared
// mistake cannot hide.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { classifyBuffer, type BufferClass, type ClassifierContext } from '../src/shared/attention-classifier';
import { parseInkSelect, menuToButtons } from '../src/shared/ink-select-parser';
import { cardTitleFor } from '../src/shared/prompt-card-rules';
import { screenTextOf, visibleScreenTextOf } from '../src/shared/terminal-screen-text';
import { getScreenText, getVisibleScreenText } from '../src/renderer/hooks/terminal-registry';
import { FixtureTerminal, listPlanFixtures, loadPlanFixture, STARTUP_FIXTURE_DIR, type PlanFixture } from './helpers/plan-menu-fixtures';
import { makeRig, S, turnStarts, turnEnds } from './helpers/screens-rig';
import { SessionRecords } from '../src/main/session-record';
import { SessionScreens } from '../src/main/session-screens';

// ---- Reference copy of the renderer's decision -----------------------------------------------------------------------------------------------------
type Att = 'ok' | 'stuck';
function referenceHook(startedAt: number) {
  let previousSpinnerGlyph: string | null = null;
  let previousSpinnerGlyphAt = startedAt;
  let lastSignalSeenAt = startedAt;
  let previousCounterSeconds: number | null = null;
  let pendingState: Att = 'ok';
  let pendingStreak = 0;
  const map = (cls: BufferClass): Att => (cls === 'thinking-stalled' ? 'stuck' : 'ok');
  return (tail: string[], now: number): { mapped: Att; shouldDispatch: boolean } => {
    const ctx: ClassifierContext = { bufferTail: tail, previousSpinnerGlyph, secondsSincePreviousGlyph: (now - previousSpinnerGlyphAt) / 1000, previousCounterSeconds };
    const result = classifyBuffer(ctx);
    if (result.spinnerGlyph !== null) {
      lastSignalSeenAt = now;
      if (result.spinnerGlyph !== previousSpinnerGlyph) { previousSpinnerGlyph = result.spinnerGlyph; previousSpinnerGlyphAt = now; }
    }
    const prior = previousCounterSeconds;
    if (result.counterSeconds !== null && prior !== null && result.counterSeconds > prior) lastSignalSeenAt = now;
    previousCounterSeconds = result.counterSeconds;
    let mapped = map(result.class);
    if (mapped === 'ok' && result.class === 'unknown' && now - lastSignalSeenAt >= 20_000) mapped = 'stuck';
    if (mapped === pendingState) pendingStreak += 1; else { pendingState = mapped; pendingStreak = 1; }
    return { mapped, shouldDispatch: mapped === 'ok' || pendingStreak >= 5 };
  };
}

// A usage-limit menu as Claude Code draws it: the parser titles it from the body's "limit to reset" sentence.
const USAGE_LIMIT = '\x1b[2J\x1b[HYou have hit your usage limit. Wait for the limit to reset, or upgrade.\r\nWhat do you want to do?\r\n\r\n❯ 1. Stop and wait\r\n  2. Upgrade your plan\r\n\r\nEnter to confirm · Esc to cancel';

// Claude Code's empty message box, as it draws it once started.
const MESSAGE_BOX = '────────────────────\r\n❯ \r\n────────────────────\r\n  ? for shortcuts';

const open: FixtureTerminal[] = [];
afterEach(() => { while (open.length) open.pop()!.dispose(); });

const decode = (fx: PlanFixture, i: number): string => Buffer.from(fx.chunks[i].b64, 'base64').toString('utf8');

describe('the computer reads a screen exactly as the window does (real captures, every step)', () => {
  const files = listPlanFixtures();
  it('has captures to compare', () => { expect(files.length).toBeGreaterThan(10); });

  it.each(files)('%s: same screen text after every chunk, from both reads', async (file) => {
    const fx = loadPlanFixture(file);
    const ref = new FixtureTerminal(fx); open.push(ref);
    const rig = makeRig({ started: true });
    const resizeAt = fx.marks.find((m) => m.label.startsWith('resize '));
    // A turn is running, so the computer keeps a terminal; the capture is replayed into it chunk by chunk.
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.screens.noteResize(S, fx.cols, fx.rows);
    for (let i = 0; i < fx.chunks.length; i++) {
      if (resizeAt && i === resizeAt.chunkIndex) { const [c, r] = resizeAt.label.split(' ')[1].split('x').map(Number); rig.screens.noteResize(S, c, r); }
      rig.output(decode(fx, i));
      await ref.advanceTo(i + 1);
      await rig.settle();
      const term = rig.term();
      expect(term, `a terminal exists while a turn runs (chunk ${i})`).not.toBeNull();
      const mine40 = screenTextOf(term!.buffer.active, 40);
      const theirs40 = getScreenText(ref.id, 40) ?? '';
      expect(mine40, `40-row tail, chunk ${i}`).toBe(theirs40);
      expect(visibleScreenTextOf(term!.buffer.active, term!.rows), `visible screen, chunk ${i}`).toBe(getVisibleScreenText(ref.id) ?? '');
    }
  });

  it('the stuck decision matches the window\'s, second by second, through a real capture and a long stall after it', async () => {
    const fx = loadPlanFixture('cc-2.1.281-default-120x40.json');
    const ref = new FixtureTerminal(fx); open.push(ref);
    const rig = makeRig({ started: true });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.screens.noteResize(S, fx.cols, fx.rows);
    const refHook = referenceHook(rig.now());
    const startAt = rig.now();
    const shown: Att[] = [];                       // what the window's rule would have shown, each time it would change
    let windowShows: Att = 'ok';
    let next = 0;
    // Replay the capture on its own clock (ms), then keep ticking for 50 s more with nothing changing.
    const lastT = fx.chunks[fx.chunks.length - 1].t;
    for (let sec = 1; sec <= Math.ceil(lastT / 1000) + 50; sec++) {
      const until = sec * 1000;
      while (next < fx.chunks.length && fx.chunks[next].t <= until) { rig.output(decode(fx, next)); next++; }
      await ref.advanceTo(next);
      await rig.settle();
      await rig.advance(startAt + until - rig.now());    // fires the computer's own 1 s tick
      const { mapped, shouldDispatch } = refHook((getScreenText(ref.id, 40) ?? '').split('\n'), startAt + until);
      if (shouldDispatch && mapped !== windowShows) { windowShows = mapped; shown.push(mapped); }
    }
    const mine = rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state);
    expect(shown.length, 'the stall at the end must be long enough to exercise "stuck"').toBeGreaterThan(0);
    expect(mine).toEqual(shown);
  });

  it('a spinner that stops turning is stuck after the same 30 seconds and five readings the window waits for, and an ok clears it at once', async () => {
    const rig = makeRig({ started: true });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.output('\x1b[2J\x1b[H✻ Pondering… (12s · esc to interrupt)');
    const at = rig.now();
    await rig.advance(34_000);
    expect(rig.lives().filter((l) => l.kind === 'attention')).toEqual([]);   // 34 s in: past 30 s but the five-reading debounce has not held
    await rig.advance(8_000);
    expect(rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state)).toEqual(['stuck']);
    expect(rig.now() - at).toBeGreaterThan(30_000);
    for (const [type, payload] of turnEnds()) rig.note(type, payload);        // the turn ends: the banner is taken back at once
    expect(rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state)).toEqual(['stuck', 'ok']);
  });
});

describe('positive queue input safety', () => {
  it('wakes the queue when an ask closes with no new terminal output', async () => {
    const rig = makeRig({ started: true });
    const rule = '─'.repeat(40); rig.output(`\x1b[2J\x1b[H${rule}\r\n❯ \r\n${rule}`); await rig.settle();
    const need = rig.records.screenNeed(S)!; const spy = vi.spyOn(rig.records, 'screenNeed');
    spy.mockReturnValue({ ...need, asking: true, holdsMessageBox: true }); rig.screens.refresh(S);
    const before = rig.wakes(); expect(rig.screens.queueInputSafe(S)).toBe(false);
    spy.mockReturnValue({ ...need, asking: false, holdsMessageBox: false }); rig.screens.refresh(S);
    expect(rig.wakes()).toBe(before + 1);
    rig.screens.refresh(S); expect(rig.wakes()).toBe(before + 1); // only the closing edge, not every refresh
    spy.mockRestore();
  });
  it('a helper agent\'s open question does not stop the queue typing into the message box; the conversation\'s own question does', async () => {
    const rig = makeRig({ started: true });
    const rule = '─'.repeat(40); rig.output(`\x1b[2J\x1b[H${rule}\r\n❯ \r\n${rule}`); await rig.settle();
    const ask = (id: string, extra: Record<string, unknown> = {}) => rig.note('hook:event', { type: 'PermissionRequest', sessionId: S, payload: { _requestId: id, tool_name: 'Bash', ...extra }, timestamp: 1 });
    ask('agent', { agent_id: 'a7b62d22a882e3052', agent_type: 'general-purpose' });
    expect(rig.screens.queueInputBlock(S)).toBeNull();
    expect(rig.screens.queueInputSafe(S)).toBe(true);
    ask('own');
    expect(rig.screens.queueInputBlock(S)).toBe('question');
    const before = rig.wakes();
    rig.note('hook:event', { type: 'PermissionResolved', sessionId: S, payload: { _requestId: 'own' }, timestamp: 2 });
    expect(rig.wakes()).toBe(before + 1); // the conversation's own question closing wakes the queue, the helper's still open
    expect(rig.screens.queueInputSafe(S)).toBe(true);
    // A menu Claude Code draws over the box is still refused, whoever asked.
    rig.output(USAGE_LIMIT); await rig.settle();
    expect(rig.screens.queueInputBlock(S)).toBe('screen');
  });
  it('names why the queue may not type: no terminal, bytes still parsing, a question, or the screen', async () => {
    const rig = makeRig({ started: true });
    const rule = '─'.repeat(40); rig.output(`\x1b[2J\x1b[H${rule}\r\n❯ \r\n${rule}`);
    expect(rig.screens.queueInputBlock(S)).toBe('updating');
    await rig.settle(); expect(rig.screens.queueInputBlock(S)).toBeNull();
    rig.note('hook:event', { type: 'PasswordRequest', sessionId: S, payload: { _requestId: 'pw' }, timestamp: 1 });
    expect(rig.screens.queueInputBlock(S)).toBe('question');
    rig.screens.forget(S); expect(rig.screens.queueInputBlock(S)).toBe('no-terminal');
  });
  it('requires a fully parsed known message box and refuses blank, pending, popup and forgotten screens', async () => {
    const rig = makeRig({ started: true });
    expect(rig.screens.queueInputSafe(S)).toBe(false);
    const rule = '─'.repeat(40); rig.output(`\x1b[2J\x1b[H${rule}\r\n❯ \r\n${rule}`);
    expect(rig.screens.queueInputSafe(S)).toBe(false); // parse has not acknowledged these bytes
    await rig.settle(); expect(rig.screens.queueInputSafe(S)).toBe(true);
    rig.output(USAGE_LIMIT); expect(rig.screens.queueInputSafe(S)).toBe(false);
    await rig.settle(); expect(rig.screens.queueInputSafe(S)).toBe(false);
    rig.screens.forget(S); expect(rig.screens.queueInputSafe(S)).toBe(false);
  });
});

describe('every live Claude Code session has one terminal, from its start to its end', () => {
  it('a session has its terminal from the moment it begins, an idle one costs no work, and its end disposes it', async () => {
    const rig = makeRig({ started: true });
    expect(rig.screens.terminalCount()).toBe(1);
    // The message box as Claude Code draws it (a rule, the ❯ row, a rule): a screen with no box reads as a pop-up holding the keyboard, which is something to say.
    const rule = '─'.repeat(40);
    for (let i = 0; i < 50; i++) rig.output(`\x1b[2J\x1b[H${rule}\r\n❯ \x1b[2mstatus ${i}\x1b[22m\r\n${rule}`);
    await rig.advance(10_000);
    expect(rig.created()).toBe(1);                                 // never made again, never disposed while the session lives
    expect(rig.lives().length).toBe(0);                            // and says nothing while nothing is wrong
    rig.records.drop(S);
    expect(rig.screens.terminalCount()).toBe(0);
  });

  it('is fed every chunk from the first byte, once each', async () => {
    const rig = makeRig({ started: true });
    rig.output('\x1b[2J\x1b[Hbefore the turn');
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.output('\r\nduring the turn');
    await rig.settle();
    expect(screenTextOf(rig.term()!.buffer.active, 40)).toBe('before the turn\nduring the turn');
  });

  it('only a Claude Code session is read (a shell or a native session never gets a terminal)', async () => {
    const rig = makeRig({ started: false, claude: false });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.output('hello');
    await rig.advance(2_000);
    expect(rig.screens.terminalCount()).toBe(0);
  });

  it('keeps only a short scrollback (the check reads 40 rows and the card reader the visible screen)', async () => {
    const rig = makeRig({ started: true });
    rig.output(Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\r\n'));
    await rig.settle();
    expect(rig.term()!.buffer.active.length).toBeLessThanOrEqual(60 + rig.term()!.rows);
  });

  it('a write that finishes after its terminal was disposed does not disturb the next terminal of the session', () => {
    // Fake terminals whose write callbacks the test fires by hand, and which count how often the stuck check reads them.
    const made: Array<{ callbacks: Array<() => void>; reads: number }> = [];
    const records = new SessionRecords(); records.begin(S);
    records.note(S, 'hook:event', { type: 'SessionStart', sessionId: S, payload: {} });
    const timers: Array<() => void> = [];
    const screens = new SessionScreens({
      records, live: { attention() {}, showPrompt() {}, dismissPrompt() {} } as any, isClaude: () => true,
      setTimer: () => ({}), clearTimer: () => {}, setRepeat: (fn) => { timers.push(fn); return {}; }, clearRepeat: () => {},
      createTerminal: () => {
        const t = { callbacks: [] as Array<() => void>, reads: 0 }; made.push(t);
        return {
          rows: 24, resize() {}, dispose() {}, write: (_d: string, cb?: () => void) => { if (cb) t.callbacks.push(cb); },
          buffer: { active: { get length() { t.reads++; return 0; }, getLine: () => undefined } },
        } as any;
      },
    });
    screens.refresh(S);
    screens.noteOutput(S, 'first');                                 // terminal 1 has a parse in flight
    screens.forget(S);                                              // the session record is recreated: terminal 1 goes
    records.drop(S); records.begin(S);
    records.note(S, 'hook:event', { type: 'SessionStart', sessionId: S, payload: {} });
    screens.refresh(S);                                             // terminal 2
    screens.noteOutput(S, 'second');                                // terminal 2 has a parse in flight
    for (const [type, payload] of turnStarts()) records.note(S, type, payload);   // the check starts, and waits for that parse
    screens.refresh(S);
    const readsBefore = made[1].reads;
    made[0].callbacks.forEach((cb) => cb());                        // terminal 1's late callback lands
    expect(made[1].reads, 'a stale callback must not start the check early').toBe(readsBefore);
    made[1].callbacks.forEach((cb) => cb());                        // terminal 2's own parse finishes: now it may
    expect(made[1].reads).toBeGreaterThan(readsBefore);
    screens.stop();
  });

  it('a scan reads the screen once for both the cards and the keyboard, reuses it until the screen can have changed, and still sees every change', async () => {
    // A fake terminal whose screen is whatever was last written, whose write callbacks the test fires by hand, and which counts screen reads.
    const t = { lines: [] as string[], callbacks: [] as Array<() => void>, reads: 0 };
    const records = new SessionRecords(); records.begin(S);
    records.note(S, 'hook:event', { type: 'SessionStart', sessionId: S, payload: {} });
    const scans: Array<() => void> = [];
    const blocks: Array<unknown> = [];
    const screens = new SessionScreens({
      records, live: { attention() {}, showPrompt() {}, dismissPrompt() {}, inputBlock: (_id: string, b: unknown) => { blocks.push(b); } } as any,
      isClaude: () => true,
      setTimer: (fn) => { scans.push(fn); return {}; }, clearTimer: () => {}, setRepeat: () => ({}), clearRepeat: () => {},
      createTerminal: () => ({
        rows: 24, resize() {}, dispose() {},
        write: (d: string, cb?: () => void) => { t.lines = d.split('\n'); if (cb) t.callbacks.push(cb); },
        // One screen read takes `buffer.active` once, so that is what is counted.
        buffer: { get active() {
          t.reads++;
          return { length: t.lines.length, getLine: (y: number) => (y < t.lines.length ? { isWrapped: false, translateToString: () => t.lines[y] } : undefined) };
        } },
      }) as any,
    });
    const scan = () => { const due = scans.splice(0); due.forEach((fn) => fn()); };
    const parsed = () => { const cbs = t.callbacks.splice(0); cbs.forEach((cb) => cb()); };
    const rule = '─'.repeat(40);
    const box = `${rule}\n❯ \n${rule}`;

    screens.refresh(S);
    screens.noteOutput(S, box); parsed();
    scan();
    expect(t.reads, 'cards and keyboard share one read').toBe(1);
    screens.refresh(S); scan();                                     // the record changed, the screen did not
    expect(t.reads, 'no new bytes: the last read is reused').toBe(1);

    screens.noteOutput(S, 'Switch model?\n❯ 1. Opus\n  2. Sonnet'); parsed();   // a pop-up takes the keyboard
    scan();
    expect(t.reads).toBe(2);
    expect(blocks.at(-1), 'the change is still seen').toMatchObject({ kind: 'popup' });

    screens.noteResize(S, 100, 30); scan();                         // a resize can re-lay the screen out
    expect(t.reads).toBe(3);

    screens.noteOutput(S, box);                                     // still parsing: a read is good only for the task it was made in
    scan(); const during = t.reads;
    await Promise.resolve();
    screens.refresh(S); scan();
    expect(t.reads, 'a read taken mid-parse is not reused in a later task').toBe(during + 1);
    parsed(); scan();
    expect(blocks.at(-1), 'the box is back: the keyboard is the message box again').toBeNull();
    screens.stop();
  });
});

describe('what the turn is doing decides whether the check runs', () => {
  const tool = (type: 'tool-use' | 'tool-result', id: string) => ['transcript:event', { type, sessionId: S, uuid: `${type}-${id}`, timestamp: 1, data: { toolUseId: id, toolName: 'Bash' } }] as const;
  const stalled = async (rig: ReturnType<typeof makeRig>) => { rig.output('\x1b[2J\x1b[H✻ Pondering… (12s · esc to interrupt)'); await rig.advance(45_000); };

  it('does not run while a tool is running, and starts again with a fresh count when it finishes', async () => {
    const rig = makeRig({ started: true });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.note(...tool('tool-use', 't1'));
    await stalled(rig);
    expect(rig.lives().filter((l) => l.kind === 'attention')).toEqual([]);       // a long tool is busy, not stuck
    rig.note(...tool('tool-result', 't1'));
    await rig.advance(33_000);
    expect(rig.lives().filter((l) => l.kind === 'attention')).toEqual([]);       // the count restarted at the tool's end
    await rig.advance(10_000);
    expect(rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state)).toEqual(['stuck']);
  });

  it('does not run while an ask is waiting on the person, and a banner already up is taken back when one opens', async () => {
    const rig = makeRig({ started: true });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    await stalled(rig);
    expect(rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state)).toEqual(['stuck']);
    rig.note('hook:event', { type: 'PermissionRequest', sessionId: S, payload: { _requestId: 'r1', tool_name: 'Bash' } });
    expect(rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state)).toEqual(['stuck', 'ok']);
  });
});

describe('with no computer window open, the phone is still told (the dots and the banner)', () => {
  it('the summary a phone draws its dot from says "stuck", the event a watching phone applies says so too, and a phone that connects later is handed it', async () => {
    const rig = makeRig({ started: true });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.output('\x1b[2J\x1b[H✻ Pondering… (12s · esc to interrupt)');
    await rig.advance(45_000);
    // No window anywhere in this rig: only the record, the screens and the publisher exist.
    expect(rig.records.summary(S)).toMatchObject({ working: true, attention: 'stuck' });
    expect(rig.lives().filter((l) => l.kind === 'attention').map((l) => l.state)).toEqual(['stuck']);
    expect(rig.records.liveFill(S)).toContainEqual({ type: 'session:live', payload: { sessionId: S, kind: 'attention', state: 'stuck' } });
    for (const [type, payload] of turnEnds()) rig.note(type, payload);
    expect(rig.records.summary(S)!.attention).toBe('ok');
  });
});

describe('cards: the computer reads the same menus the window did, from real captures', () => {
  interface Startup extends PlanFixture { marks: { t: number; label: string; chunkIndex: number }[] }
  const startups = listPlanFixtures(STARTUP_FIXTURE_DIR).filter((f) => !f.includes('answer-no') && !f.includes('digit-ignored'));
  const plans = listPlanFixtures();

  /** Replay a capture into the computer's terminal (in pieces of `split` bytes, 0 = as captured) and into the window's own, and collect what each decides. */
  async function replay(dir: string | undefined, file: string, started: boolean, split: number, hookAsk = false) {
    const fx = (dir ? loadPlanFixture(file, dir) : loadPlanFixture(file)) as Startup;
    const ref = new FixtureTerminal(fx); open.push(ref);
    const rig = makeRig({ started });                       // started:false = Claude Code has run no hook yet; true = an idle, already-started session
    rig.screens.noteResize(S, fx.cols, fx.rows);
    // hookAsk: the hook system reported a permission ask for the whole replay, so its card owns any menu and no generic card may appear beside it.
    if (hookAsk) rig.note('hook:event', { type: 'PermissionRequest', sessionId: S, payload: { _requestId: 'ask1', tool_name: 'Bash' }, timestamp: 1 });
    const seen: Array<{ promptId: string; title: string; buttons: any[]; defaultIndex?: number }> = [];
    const expected: typeof seen = [];
    let lastExpectedId = '';
    for (let i = 0; i < fx.chunks.length; i++) {
      const text = decode(fx, i);
      if (split > 0) for (let k = 0; k < text.length; k += split) rig.output(text.slice(k, k + split)); else rig.output(text);
      await ref.advanceTo(i + 1);
      await rig.settle();
      await rig.advance(1_200);                                 // past the show debounce (a generic card waits a full second)
      // What the window's own rule decides from the same screen.
      const menu = parseInkSelect(getVisibleScreenText(ref.id) ?? '');
      const card = menu ? cardTitleFor(menu, !started, getVisibleScreenText(ref.id) ?? '') : null;
      const title = card && !(hookAsk && card.generic) ? card.title : null;
      if (menu && title && menu.id !== lastExpectedId) {
        const buttons = menuToButtons(menu);
        expected.push({ promptId: menu.id, title, buttons: buttons.map((b) => ({ label: b.label, input: b.input, ...(b.pick ? { pick: b.pick } : {}) })), ...(buttons.some((b) => b.pick) ? { defaultIndex: menu.selectedIndex } : {}) });
      }
      lastExpectedId = menu ? menu.id : '';
      for (const l of rig.lives()) if (l.kind === 'prompt-show' && !seen.some((x) => x.promptId === l.promptId)) seen.push({ promptId: l.promptId, title: l.title, buttons: l.buttons.map((b: any) => ({ label: b.label, input: b.input, ...(b.pick ? { pick: b.pick } : {}) })), ...(l.defaultIndex !== undefined ? { defaultIndex: l.defaultIndex } : {}) });
    }
    await rig.advance(2_000);
    const stillThere = parseInkSelect(getVisibleScreenText(ref.id) ?? '');
    return { seen, expected, open: rig.records.openPrompts(S).length, shouldBeOpen: stillThere && (() => { const c = cardTitleFor(stillThere, !started, getVisibleScreenText(ref.id) ?? ''); return c && !(hookAsk && c.generic); })() ? 1 : 0 };
  }

  it.each(startups)('%s: while the session is starting, a card goes up for each dialog the window would have drawn one for, with the same buttons, and comes down when the dialog goes', async (file) => {
    const r = await replay(STARTUP_FIXTURE_DIR, file, false, 0);
    expect(r.seen).toEqual(r.expected);
    expect(r.open).toBe(r.shouldBeOpen);
  });

  // Claude Code spaces words with cursor moves, so the bytes do not look like a dialog: an idle, started
  // session must get the same cards however output is chunked.
  it.each([0, 8, 40])('every startup capture replayed into an IDLE, ALREADY-STARTED session (chunks cut every %i bytes) gives the cards the window rule gives', async (split) => {
    let total = 0;
    for (const file of startups) {
      const r = await replay(STARTUP_FIXTURE_DIR, file, true, split);
      expect(r.seen, file).toEqual(r.expected);
      expect(r.open, file).toBe(r.shouldBeOpen);
      total += r.expected.length;
      for (const o of open.splice(0)) o.dispose();
    }
    expect(total, 'the window rule must find cards in these captures, or this proves nothing').toBeGreaterThanOrEqual(15);
  }, 120_000);

  it.each(plans)('%s: replayed into an idle, started session with its hook ask up, the same cards as the window rule (a permission menu is no setup card)', async (file) => {
    const r = await replay(undefined, file, true, 0, true);
    expect(r.seen).toEqual(r.expected);
  });

  // The card of a question comes down a moment AFTER the screen has changed, with no further output to say so:
  // a message refused in between would wait for the queue's slow retry.
  it('every start question: nothing may be typed while it is up, and the queue is told as soon as its card is gone', async () => {
    const titles = new Set<string>();
    for (const file of startups) {
      const fx = loadPlanFixture(file, STARTUP_FIXTURE_DIR) as Startup;
      const rig = makeRig({ started: false });
      rig.screens.noteResize(S, fx.cols, fx.rows);
      for (let i = 0; i < fx.chunks.length; i++) {
        rig.output(decode(fx, i));
        await rig.settle(); await rig.advance(1_200);
        if (rig.records.openPrompts(S).length) break;
      }
      const up = rig.records.openPrompts(S);
      if (!up.length) continue;
      titles.add(up[0].title);
      expect(rig.screens.queueInputSafe(S), file).toBe(false);
      const before = rig.safeWakes();
      expect(before, file).toBe(0);
      rig.output('\x1b[2J\x1b[H\x1b[3J' + MESSAGE_BOX);
      await rig.advance(10_000);
      expect(rig.screens.queueInputSafe(S), file).toBe(true);
      expect(rig.safeWakes(), `${file}: ${up[0].title}`).toBeGreaterThan(0);
    }
    expect([...titles].sort()).toEqual(['Choose a Theme', 'Skip Permissions Warning', 'Trust This Folder?']);   // the start questions the captures hold that get a card
  }, 120_000);

  it('a menu a permission ask owns is left alone, and a numbered list in a reply is not a card once the session has started', async () => {
    const rig = makeRig({ started: true });
    for (const [type, payload] of turnStarts()) rig.note(type, payload);
    rig.note('hook:event', { type: 'PermissionRequest', sessionId: S, payload: { _requestId: 'r1', tool_name: 'Bash' } });
    rig.output('\x1b[2J\x1b[HDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n\r\nEsc to cancel');
    await rig.advance(2_000);
    expect(rig.records.openPrompts(S)).toEqual([]);
    rig.note('hook:event', { type: 'PermissionResolved', sessionId: S, payload: { _requestId: 'r1' } });
    await rig.advance(5_000);
    expect(rig.records.openPrompts(S)).toEqual([]);                       // "Do you want to proceed?" is not a known setup prompt
  });

  it('a usage-limit dialog in an idle session gets a card, and it comes down with the dialog', async () => {
    const rig = makeRig({ started: true });
    rig.output(USAGE_LIMIT);
    await rig.settle();
    await rig.advance(1_000);
    expect(rig.records.openPrompts(S).map((p) => p.title)).toEqual(['Usage Limit Reached']);
    rig.output('\x1b[2J\x1b[H❯ \r\n? for shortcuts');
    await rig.advance(10_000);
    expect(rig.records.openPrompts(S)).toEqual([]);
  });
});

describe('a chat that ends while a menu driver waits on its screen', () => {
  it('wakes the waiter at once and leaves no waiting entry behind', async () => {
    const rig = makeRig();
    let woke = false;
    const waiting = rig.screens.nextUpdate(S, 60_000).then(() => { woke = true; });
    rig.screens.forget(S);
    await waiting;                                                  // resolves without waiting out its 60 s
    expect(woke).toBe(true);
    expect((rig.screens as unknown as { updateWaiters: Map<string, unknown> }).updateWaiters.size).toBe(0);
  });
});
