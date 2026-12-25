// The look-only terminal of a watched chat: what travels, when, and that nothing goes back to the other device's terminal.
import { describe, expect, it } from 'vitest';
import { applyScreenPatch, lineRuns, screenPatch, RUN_BOLD, type ScreenRun, type WatchScreen } from '../../src/shared/watch-screen';
import { fitScreen, TermFeed, TERM_MAX_BYTES, TERM_WIDTH_GRACE_MS, TERM_LEASE_MS, TERM_SEND_MIN_MS, TERM_WINDOW } from '../../src/main/mesh/watch/term-feed';
import { enc, GROUP_WATCH, K, parseBody } from '../../src/main/mesh/watch';
import { SessionScreens } from '../../src/main/session-screens';
import { settle, watchWorld, type FakeChatHost } from './watch-world';

const screen = (...lines: string[]): WatchScreen => ({ cols: 80, lines: lines.map((t): ScreenRun[] => (t ? [[t, null, null, 0]] : [])) });
const text = (s: WatchScreen): string[] => s.lines.map((l) => l.map((r) => r[0]).join(''));

function fakeClock() {
  let now = 1_000_000; const timers: Array<{ fn: () => void; every: number; next: number; off: boolean }> = [];
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => { const t = { fn, every: 0, next: now + ms, off: false }; timers.push(t); return { cancel: () => { t.off = true; } }; },
    setInterval: (fn: () => void, ms: number) => { const t = { fn, every: ms, next: now + ms, off: false }; timers.push(t); return { cancel: () => { t.off = true; } }; },
    advance(ms: number) {
      for (const end = now + ms; now < end;) {
        now += 100;
        for (const t of timers) while (!t.off && t.next <= now) { t.fn(); if (!t.every) t.off = true; else t.next += t.every; }
      }
    },
  };
}

function feed() {
  const clock = fakeClock(); const sent: Array<{ seq: number; patch: any }> = [];
  const host = { gen: 1, screen: screen('hello') };
  const f = new TermFeed({ clock, screen: () => ({ ...host.screen, gen: host.gen }), send: (_d, _v, seq, json) => { sent.push({ seq, patch: JSON.parse(json) }); return true; } });
  const change = (line: string) => { host.gen++; host.screen = screen(...text(host.screen), line); };
  return { clock, sent, f, change, host };
}

describe('what travels', () => {
  it('a whole screen first, then only the lines that changed, also when it scrolled', () => {
    const a = screen('one', 'two', 'three');
    const first = screenPatch(null, a)!;
    expect(first.reset).toBe(true);
    const b = screen('two', 'three', 'four');
    const second = screenPatch(a, b)!;
    expect(second).toMatchObject({ drop: 1, set: [[2, [['four', null, null, 0]]]] });
    expect(text(applyScreenPatch(applyScreenPatch(null, first), second)!)).toEqual(['two', 'three', 'four']);
    expect(screenPatch(b, b)).toBeNull();
  });
  it('keeps colour and weight, as data and never as terminal codes', () => {
    const cell = (ch: string, bold: number) => ({ getChars: () => ch, getWidth: () => 1, getFgColor: () => 2, getBgColor: () => 0, isFgDefault: () => false, isBgDefault: () => true, isFgPalette: () => true, isBgPalette: () => false, isBold: () => bold, isItalic: () => 0, isUnderline: () => 0, isDim: () => 0, isInverse: () => 0, isStrikethrough: () => 0 });
    const cells = [cell('o', 1), cell('k', 1)];
    expect(lineRuns({ getCell: (x) => cells[x] }, 2)).toEqual([['ok', 2, null, RUN_BOLD]]);
  });
  it('a terminal that asks the computer a question (where is the cursor?) sends no question to the watcher', async () => {
    const screens = new SessionScreens({ records: { screenNeed: () => ({ asking: false, started: true, permissionCard: false, working: false, toolRunning: false, holdsMessageBox: false }) } as any, live: { attention() {}, showPrompt() {}, dismissPrompt() {}, inputBlock() {} } as any, isClaude: () => true });
    screens.noteOutput('s', 'before \x1b[6n\x1b[c\x1b]11;?\x07after');
    await screens.nextUpdate('s', 500);
    const drawn = screens.styledScreen('s')!;
    expect(text(drawn)).toEqual(['before after']);
    expect(JSON.stringify(drawn)).not.toContain('\\u001b');
    screens.forget('s');
  });
  it('a screen that does not fit what is held, or is malformed, is refused', () => {
    expect(applyScreenPatch(null, { cols: 80, drop: 0, count: 1, set: [] })).toBeNull();
    expect(applyScreenPatch(null, { cols: 80, drop: 0, count: 1, set: [[0, [['x', 'red', null, 0]]]], reset: true })).toBeNull();
    expect(applyScreenPatch(null, { cols: 80, drop: 0, count: 100000, set: [], reset: true })).toBeNull();
  });
  it('the two new messages are checked shapes: a newer field is dropped', () => {
    const v = 'ab';
    expect(() => parseBody(K.term, enc({ version: v, on: true, ack: 0, full: false }))).not.toThrow();
    expect(parseBody(K.term, enc({ version: v, on: true, ack: 0, full: false, keys: '\r' } as never))).not.toHaveProperty('keys');
    expect(parseBody(K.screen, enc({ version: v, hostEntry: v, seq: 1, json: '{}', extra: 1 } as never))).not.toHaveProperty('extra');
    expect(GROUP_WATCH).toBeTruthy();
  });
});

describe('how often it travels', () => {
  it('nothing while the screen is still, and at most one frame each two seconds while it changes', () => {
    const t = feed();
    t.f.hear('d', 'v', true, 0, true);
    expect(t.sent).toHaveLength(1);
    t.clock.advance(30_000);
    expect(t.sent).toHaveLength(1);
    for (let i = 0; i < 100; i++) { t.change(`line ${i}`); t.clock.advance(200); t.f.hear('d', 'v', true, t.sent.length, false); }
    expect(t.sent.length).toBeLessThanOrEqual(1 + Math.ceil(20_000 / TERM_SEND_MIN_MS) + 1);
    expect(t.sent.length).toBeGreaterThan(8);
  });
  it('a viewer that does not keep up gets no backlog: it waits, then receives the newest screen whole', () => {
    const t = feed();
    t.f.hear('d', 'v', true, 0, true);
    for (let i = 0; i < 6; i++) { t.change(`line ${i}`); t.clock.advance(2000); }
    expect(t.sent).toHaveLength(TERM_WINDOW);
    t.change('newest');
    t.clock.advance(20_000);
    const last = t.sent[t.sent.length - 1].patch;
    expect(last.reset).toBe(true);
    expect(JSON.stringify(last)).toContain('newest');
  });
  it('stops when the view closes, and by itself when the viewer is no longer heard from', () => {
    const t = feed();
    t.f.hear('d', 'v', true, 0, true);
    t.f.hear('d', 'v', false, 0, false);
    t.change('a'); t.clock.advance(5000);
    expect(t.sent).toHaveLength(1);
    expect(t.f.size).toBe(0);
    t.f.hear('d', 'v', true, 0, true);
    t.clock.advance(TERM_LEASE_MS + 1000);
    expect(t.f.size).toBe(0);
  });
});

describe('between two devices', () => {
  it('the screen arrives while asked for, follows changes, and stops when the view stops asking', async () => {
    const w = await watchWorld(['host', 'watcher']);
    const host = w.devs.host.chat as FakeChatHost & { terminal?: (v: string) => unknown };
    let gen = 1; let shown = screen('hello');
    host.terminal = () => ({ ...shown, gen });
    host.hosted.set('chat-1', 'claim-1');
    const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, 'chat-1');
    await settle();
    expect(w.devs.watcher.framesSeen).not.toContain(K.screen);   // nobody opened the terminal
    p.terminal(true);
    await settle();
    let held = p.terminal(true) as { rev: number; screen: WatchScreen };
    expect(text(held.screen)).toEqual(['hello']);
    shown = screen('hello', 'world'); gen++;
    for (let i = 0; i < 3; i++) { await w.clock.advance(1000); held = p.terminal(true) as typeof held; }
    expect(text(held.screen)).toEqual(['hello', 'world']);
    // the view was hidden: nothing says so, the asking just stops
    await w.clock.advance(5000);
    const frames = w.devs.watcher.framesSeen.filter((k) => k === K.screen).length;
    shown = screen('unseen'); gen++;
    await w.clock.advance(10_000);
    expect(w.devs.watcher.framesSeen.filter((k) => k === K.screen).length).toBe(frames);
    // and nothing was ever done on the running device on the watcher's behalf
    expect(host.calls).toEqual([]);
  });
  it('the width a phone asks for reaches the running device, and is given back after it stops', async () => {
    const w = await watchWorld(['host', 'watcher']);
    const host = w.devs.host.chat as FakeChatHost & { lendWidth?: (v: string, cols: number) => () => void };
    const lent: Array<number | 'back'> = [];
    host.lendWidth = (_v, cols) => { lent.push(cols); return () => lent.push('back'); };
    host.hosted.set('chat-1', 'claim-1');
    const p = w.devs.watcher.watching.client.watch(w.devs.host.hex, 'chat-1');
    await settle();
    p.terminal(true, 48); await settle();
    expect(lent).toEqual([48]);
    p.terminal(true, 90); await settle();   // turned sideways
    expect(lent).toEqual([48, 90]);
    p.terminal(false); await settle();
    await w.clock.advance(TERM_WIDTH_GRACE_MS + 1000);
    expect(lent).toEqual([48, 90, 'back']);
  });
});

describe('a screen too big to send', () => {
  const rainbow: WatchScreen = { cols: 300, lines: Array.from({ length: 140 }, (_, y): ScreenRun[] => Array.from({ length: 300 }, (_c, x): ScreenRun => ['x', `#${((y * 300 + x) % 0xffffff).toString(16).padStart(6, '0')}`, null, 0])) };
  it('goes without its colours, and only the newest lines when that is still too big', () => {
    const fitted = fitScreen(rainbow);
    expect(Buffer.byteLength(JSON.stringify(fitted.lines))).toBeLessThanOrEqual(TERM_MAX_BYTES);
    expect(fitted.lines).toHaveLength(140);
    expect(fitted.lines[0]).toEqual([['x'.repeat(300), null, null, 0]]);
    const huge: WatchScreen = { cols: 500, lines: Array.from({ length: 240 }, (_, y): ScreenRun[] => [[`${y} ${'─'.repeat(2000)}`, null, null, 0]]) };
    const cut = fitScreen(huge);
    expect(Buffer.byteLength(JSON.stringify(cut.lines))).toBeLessThanOrEqual(TERM_MAX_BYTES);
    expect(text(cut).at(-1)!.startsWith('239 ')).toBe(true);
    expect(cut.lines.length).toBeLessThan(240);
  });
  it('a send that fails is not tried again for two seconds', () => {
    const clock = fakeClock(); let tries = 0;
    const f = new TermFeed({ clock, screen: () => ({ ...screen('a'), gen: 1 }), send: () => { tries++; return false; } });
    f.hear('d', 'v', true, 0, true);
    clock.advance(TERM_SEND_MIN_MS - 100);
    expect(tries).toBe(1);
    clock.advance(600);
    expect(tries).toBe(2);
    f.stop();
  });
});

describe('a phone’s width', () => {
  /** A terminal the computer made 120 wide; `log` is every width it was given. */
  function lending() {
    const clock = fakeClock(); const log: Array<number | 'back'> = [];
    const f = new TermFeed({ clock, screen: () => null, send: () => true, lend: (_v, cols) => { log.push(cols); return () => log.push('back'); } });
    const look = (d: string, cols?: number) => f.hear(d, 'v', true, 0, false, cols);
    const stop = (d: string) => f.hear(d, 'v', false, 0, false);
    return { clock, log, f, look, stop };
  }
  it('is lent when looking starts and when it changes, not on every repeat; a computer lends nothing', () => {
    const t = lending();
    t.look('pc'); t.look('phone', 50); t.look('phone', 50); t.clock.advance(20_000); t.look('phone', 50);
    expect(t.log).toEqual([50]);
    t.look('phone', 90);
    expect(t.log).toEqual([50, 90]);
  });
  it('goes back 15 s after the looking stops, and a short look away redraws nothing back', () => {
    const t = lending();
    t.look('phone', 50); t.stop('phone'); t.clock.advance(TERM_WIDTH_GRACE_MS - 1000); t.look('phone', 50); t.stop('phone');
    t.clock.advance(TERM_WIDTH_GRACE_MS - 1000);
    expect(t.log).not.toContain('back');
    t.clock.advance(1500);
    expect(t.log.at(-1)).toBe('back');
  });
  it('goes back after 45 s of silence from a phone that vanished', () => {
    const t = lending();
    t.look('phone', 50); t.clock.advance(TERM_LEASE_MS);
    expect(t.log).toEqual([50]);
    t.clock.advance(1000);
    expect(t.log).toEqual([50, 'back']);
  });
  it('the newest phone’s width applies; when it leaves, the other’s', () => {
    const t = lending();
    t.look('a', 50); t.look('b', 70); t.stop('b'); t.stop('a'); t.clock.advance(TERM_WIDTH_GRACE_MS);
    expect(t.log).toEqual([50, 70, 50, 'back']);
  });
  it.each(['forgetChat', 'forgetDevice', 'stop'] as const)('goes back at once on %s, also while waiting to', (how) => {
    const t = lending();
    const end = () => (how === 'stop' ? t.f.stop() : t.f[how](how === 'forgetChat' ? 'v' : 'phone'));
    t.look('phone', 50); end();
    expect(t.log).toEqual([50, 'back']);
    if (how === 'forgetDevice') return;
    t.look('phone', 50); t.stop('phone'); end();
    expect(t.log).toEqual([50, 'back', 50, 'back']);
    t.clock.advance(60_000);
    expect(t.log).toHaveLength(4);
  });
  it('travels with the looking request; anything that is not a whole number is refused', () => {
    const v = 'ab'.repeat(16);
    expect(parseBody(K.term, enc({ version: v, on: true, ack: 0, full: false, cols: 48 }))).toMatchObject({ cols: 48 });
    expect(() => parseBody(K.term, enc({ version: v, on: true, ack: 0, full: false, cols: 'wide' } as never))).toThrow();
  });
});
