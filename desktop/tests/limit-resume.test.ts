// "Continue when my limit resets" (main/limit-resume.ts): what is offered, what cancels it, and that "continue"
// goes once, only into an idle chat, and never into anything on screen.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LimitResume, resetTimeFrom, isLimitStop, limitResumeFile, FIRE_GRACE_MS, LATE_MS, type UsageWindows, type LimitResumeDeps } from '../src/main/limit-resume';
import { continueClaude } from '../src/main/limit-resume-wiring';
import { parseTranscriptLine } from '../src/main/transcript-watcher';
import { readInputFocus } from '../src/shared/cc-input-focus';
import { chatGptLimitMessage, CHATGPT_APP_LIMIT_MESSAGE } from '../src/shared/chatgpt-types';
import type { LimitResumeView } from '../src/shared/session-live-types';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const HOUR = 3_600_000;
const RESET = NOW + 2 * HOUR;
const iso = (t: number) => new Date(t).toISOString();
const FULL: UsageWindows = { five_hour: { utilization: 100, resets_at: iso(RESET) }, seven_day: { utilization: 20, resets_at: iso(NOW + 90 * HOUR) } };

const RULE = '─'.repeat(40);
const idleScreen = (draft = '') => ['● You\'ve hit your session limit · resets 3:50am', RULE, `❯ ${draft}`, RULE, '  ? for shortcuts'].join('\n');
const LIMIT_MENU = ['You have hit your usage limit. Wait for the limit to reset, or upgrade.', 'What do you want to do?', '', '❯ 1. Stop and wait', '  2. Upgrade your plan', '', 'Enter to confirm · Esc to cancel'].join('\n');

/** The line Claude Code records when a plan limit refuses a turn, through the app's own transcript reader. */
function ccLimitEvents(text = "You've hit your session limit · resets 3:50am", at = NOW) {
  return parseTranscriptLine(JSON.stringify({
    type: 'assistant', uuid: 'limit-1', timestamp: iso(at), isApiErrorMessage: true, error: 'rate_limit',
    message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
  }), 'cc');
}

const made: LimitResume[] = [];
afterEach(() => { for (const m of made.splice(0)) m.stop(); });

function rig(over: Partial<LimitResumeDeps> = {}, saved: Record<string, number> = {}) {
  const h = {
    now: NOW, views: [] as Array<[string, LimitResumeView | null]>, sent: [] as string[], saved: { ...saved },
    usage: FULL as UsageWindows | null, screen: idleScreen(), card: false, working: false, live: true,
  };
  const limit = new LimitResume({
    now: () => h.now,
    publish: (id, view) => h.views.push([id, view]),
    engine: (id) => (!h.live ? null : id === 'cc' ? 'claude' : id === 'nat' ? 'native' : null),
    liveChats: () => (h.live ? [{ sessionId: 'cc', key: 'claude:abc' }, { sessionId: 'nat', key: 'native:nat' }] : []),
    usage: async () => h.usage,
    screen: () => h.screen,
    cardOpen: () => h.card,
    working: () => h.working,
    send: async (id) => { h.sent.push(id); return true; },
    store: { load: async () => ({ ...saved }), save: async (chats) => { h.saved = chats; } },
    ...over,
  });
  made.push(limit);
  const view = (id = 'cc') => [...h.views].reverse().find(([s]) => s === id)?.[1] ?? null;
  const hit = async (id = 'cc') => {
    for (const e of ccLimitEvents()) limit.noteTranscript({ ...e, sessionId: id, timestamp: h.now });
    await limit.ready;
    await Promise.resolve();
  };
  const at = async (t: number) => { h.now = t; await limit.tick(); };
  return { h, limit, view, hit, at };
}

describe('detecting a plan limit and its reset', () => {
  it('reads Claude Code\'s refusal line as a limit stop, and no other reply', () => {
    const events = ccLimitEvents();
    expect(events.map((e) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    expect(isLimitStop(events[0] as never, 'claude')).toBe(true);
    expect(isLimitStop(events[1] as never, 'claude')).toBe(false);
    const chat = { type: 'assistant-text', sessionId: 's', uuid: 'u', timestamp: 0, data: { text: "You've hit your session limit", model: 'claude-opus' } };
    expect(isLimitStop(chat, 'claude')).toBe(false);
    expect(isLimitStop({ ...events[0], data: { ...events[0].data, agentId: 'helper' } } as never, 'claude')).toBe(false);
  });

  it('reads ChatGPT\'s plan limit, not the app-share limit that names no reset', () => {
    const err = (text: string) => ({ type: 'session-error', sessionId: 's', uuid: 'u', timestamp: 0, data: { text } });
    expect(isLimitStop(err(chatGptLimitMessage('5-hour', iso(RESET))), 'native')).toBe(true);
    expect(isLimitStop(err(CHATGPT_APP_LIMIT_MESSAGE), 'native')).toBe(false);
    expect(isLimitStop(err('OpenRouter is rate limiting you'), 'native')).toBe(false);
  });

  it('takes the full window\'s reset, or the window the refusal names', () => {
    expect(resetTimeFrom(FULL, '', NOW)).toBe(RESET);
    const trailing = { five_hour: { utilization: 97, resets_at: iso(RESET) } };
    expect(resetTimeFrom(trailing, "You've hit your session limit", NOW)).toBe(RESET);
    expect(resetTimeFrom(trailing, "You've hit your Opus limit", NOW)).toBeNull();
    expect(resetTimeFrom({ five_hour: { utilization: 100, resets_at: '' } }, '', NOW)).toBeNull();
    expect(resetTimeFrom({ five_hour: { utilization: 100, resets_at: iso(NOW - 1) } }, '', NOW)).toBeNull();
    expect(resetTimeFrom(null, "You've hit your session limit", NOW)).toBeNull();
  });

  it('takes the window ChatGPT\'s sentence names when its numbers stop short of full', () => {
    const near: UsageWindows = {
      five_hour: { utilization: 99, resets_at: iso(RESET) }, seven_day: { utilization: 40, resets_at: iso(NOW + 90 * HOUR) },
      other: [{ utilization: 80, resets_at: iso(NOW + 400 * HOUR), minutes: 43_200 }],
    };
    expect(resetTimeFrom(near, chatGptLimitMessage('5-hour', iso(RESET)), NOW)).toBe(RESET);
    expect(resetTimeFrom(near, chatGptLimitMessage('weekly', iso(RESET)), NOW)).toBe(NOW + 90 * HOUR);
    expect(resetTimeFrom(near, chatGptLimitMessage('30-day', iso(RESET)), NOW)).toBe(NOW + 400 * HOUR);
    expect(resetTimeFrom(near, chatGptLimitMessage('3-hour', iso(RESET)), NOW)).toBeNull();
  });
});

describe('the offer and the wait', () => {
  it('offers, sends nothing until pressed, then sends exactly once just after the reset', async () => {
    const r = rig();
    await r.hit();
    expect(r.view()).toEqual({ phase: 'offer', resetsAt: RESET });

    await r.at(RESET + FIRE_GRACE_MS - 1);
    expect(r.h.sent).toEqual([]); // never pressed (and the offer has gone, the reset having passed)

    r.h.now = NOW;
    await r.hit();
    expect(await r.limit.action('cc', 'arm')).toEqual({ ok: true });
    expect(r.view()).toEqual({ phase: 'waiting', resetsAt: RESET });
    expect(r.h.saved).toEqual({ 'claude:abc': RESET });
    await r.at(RESET + 1000);
    expect(r.h.sent).toEqual([]);
    await r.at(RESET + FIRE_GRACE_MS);
    await r.at(RESET + FIRE_GRACE_MS + 5000);
    expect(r.h.sent).toEqual(['cc']);
    expect(r.view()).toBeNull();
    expect(r.h.saved).toEqual({});
  });

  it('offers nothing when the reset time is unknown', async () => {
    const r = rig();
    r.h.usage = null;
    await r.hit();
    await r.at(NOW + 120_000);
    expect(r.h.views).toEqual([]);
  });

  it('picks the offer up when the usage numbers arrive a moment later', async () => {
    const r = rig();
    r.h.usage = null;
    await r.hit();
    r.h.usage = FULL;
    await r.at(NOW + 5000);
    expect(r.view()?.phase).toBe('offer');
  });

  it('Cancel puts the offer back and nothing is sent', async () => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    await r.limit.action('cc', 'cancel');
    expect(r.view()?.phase).toBe('offer');
    expect(r.h.saved).toEqual({});
    await r.at(RESET + HOUR);
    expect(r.h.sent).toEqual([]);
  });

  it.each([
    ['typing in the terminal', (l: LimitResume) => l.noteInput('cc', 'h')],
    ['sending a chat message', (l: LimitResume) => l.noteTyped('cc')],
    ['a new message reaching the conversation', (l: LimitResume) => l.noteTranscript({ type: 'user-message', sessionId: 'cc', uuid: 'u2', timestamp: NOW + 1000 })],
  ])('%s cancels the wait', async (_name, act) => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    act(r.limit);
    expect(r.view()).toBeNull();
    expect(r.h.saved).toEqual({});
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual([]);
  });

  it('closing the chat stops the wait; reopened, it is only a button or an unpressed offer', async () => {
    // Closing the window ends its chats so they can be reopened next time: the wait must not be erased with them.
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    r.limit.forget('cc');
    r.h.live = false;
    expect(r.view()).toBeNull();
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual([]);
    r.h.live = true;
    await r.at(RESET + HOUR);
    expect(r.view()?.phase).toBe('missed');
    expect(r.h.sent).toEqual([]);
  });

  it('is not cancelled by the commands Claude Code records for its own limit menu', async () => {
    const r = rig();
    await r.hit();
    const line = parseTranscriptLine(JSON.stringify({
      type: 'user', uuid: 'menu-1', timestamp: iso(NOW + 1000),
      message: { role: 'user', content: '<command-name>/rate-limit-options</command-name>\n<command-args></command-args>' },
    }), 'cc');
    expect(line.map((e) => e.type)).toEqual(['user-message']);
    for (const e of line) r.limit.noteTranscript({ ...e, sessionId: 'cc' });
    expect(r.view()?.phase).toBe('offer');
  });

  it('stays armed when a notice nobody typed meets the same limit again', async () => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    r.h.now = NOW + 60_000;
    r.limit.noteTranscript({ type: 'user-message', sessionId: 'cc', uuid: 'n1', timestamp: r.h.now, data: { text: 'a helper finished', injected: 'Helper' } });
    for (const e of ccLimitEvents()) r.limit.noteTranscript({ ...e, sessionId: 'cc', uuid: 'limit-2', timestamp: r.h.now });
    await Promise.resolve();
    expect(r.view()).toEqual({ phase: 'waiting', resetsAt: RESET });
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual(['cc']);
  });

  it('is not cancelled by the terminal reporting focus or the cursor, or by the refusal\'s own turn ending', async () => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    r.limit.noteInput('cc', '\x1b[I');
    r.limit.noteInput('cc', '\x1b[12;40R');
    r.limit.noteInput('cc', '\x1b]11;rgb:0000/0000/0000\x1b\\'); // a colour report ends this way
    r.limit.noteTranscript({ type: 'turn-complete', sessionId: 'cc', uuid: 'limit-1', timestamp: NOW });
    expect(r.view()?.phase).toBe('waiting');
  });

  it('keeps the offer through the keys that answer Claude Code\'s own limit menu', async () => {
    const r = rig();
    r.h.card = true;
    await r.hit();
    r.limit.noteInput('cc', '1'); // the card's "Stop and wait" button types this into the menu
    r.h.card = false;
    r.limit.refresh('cc');
    expect(r.view()?.phase).toBe('offer');
  });

  it('does not send late after the computer slept: a Continue button instead, which sends once', async () => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    await r.at(RESET + LATE_MS + 1);
    expect(r.h.sent).toEqual([]);
    expect(r.view()?.phase).toBe('missed');
    expect(await r.limit.action('cc', 'continue')).toEqual({ ok: true });
    expect(await r.limit.action('cc', 'continue')).toEqual({ ok: false });
    expect(r.h.sent).toEqual(['cc']);
  });

  it('keeps the button when the send is refused, without retrying by itself', async () => {
    const send = vi.fn(async () => false);
    const r = rig({ send });
    await r.hit();
    await r.limit.action('cc', 'arm');
    await r.at(RESET + FIRE_GRACE_MS);
    await r.at(RESET + FIRE_GRACE_MS + HOUR);
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.view()?.phase).toBe('missed');
  });

  it('still limited after sending: a fresh offer, and nothing goes without a new press', async () => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    await r.at(RESET + FIRE_GRACE_MS);
    const next = r.h.now + 5 * HOUR;
    r.h.usage = { five_hour: { utilization: 100, resets_at: iso(next) } };
    await r.hit();
    expect(r.view()).toEqual({ phase: 'offer', resetsAt: next });
    await r.at(next + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual(['cc']);
  });

  it('stays out of the way when Claude Code is set to continue by itself', async () => {
    const r = rig();
    r.h.screen = 'Usage limit reached · set to continue automatically at 3:50am';
    await r.hit();
    expect(r.h.views).toEqual([]);

    r.h.screen = idleScreen();
    await r.hit();
    await r.limit.action('cc', 'arm');
    r.h.screen = 'Usage limit reached · set to continue automatically at 3:50am';
    await r.at(NOW + 5000);
    expect(r.view()).toBeNull();
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual([]);
  });

  it('hides the offer behind Claude Code\'s own limit menu until it is answered', async () => {
    const r = rig();
    r.h.card = true;
    await r.hit();
    expect(r.view()).toBeNull();
    r.h.card = false;
    r.limit.refresh('cc');
    expect(r.view()?.phase).toBe('offer');
  });

  it('after the app was closed: a button once the reset has passed, an unpressed offer before it', async () => {
    const past = rig({}, { 'claude:abc': NOW - HOUR });
    await past.limit.ready;
    await past.at(NOW);
    expect(past.view()?.phase).toBe('missed');
    expect(past.h.sent).toEqual([]);

    const early = rig({}, { 'claude:abc': RESET });
    await early.limit.ready;
    await early.at(NOW);
    expect(early.view()?.phase).toBe('offer');
    await early.at(RESET + FIRE_GRACE_MS);
    expect(early.h.sent).toEqual([]);
  });

  it('quitting keeps the saved wait although every chat closes', async () => {
    const r = rig();
    await r.hit();
    await r.limit.action('cc', 'arm');
    r.limit.stop();
    r.limit.forget('cc');
    expect(r.h.saved).toEqual({ 'claude:abc': RESET });
  });

  it('round-trips the saved file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-resume-'));
    const store = limitResumeFile(path.join(dir, 'limit-resume.json'));
    expect(await store.load()).toEqual({});
    await store.save({ 'native:x': RESET });
    expect(await store.load()).toEqual({ 'native:x': RESET });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('typing continue into Claude Code', () => {
  const send = async (screen: string, over: { working?: boolean; queue?: never } = {}) => {
    const written: string[] = [];
    const ok = await continueClaude('cc', {
      // The real reader of who holds the keyboard, as SessionScreens.queueInputSafe uses it.
      inputSafe: () => readInputFocus(screen).kind === 'message-box',
      screen: () => screen,
      working: () => over.working === true,
      queue: over.queue,
      write: (_s, text) => { written.push(text); return true; },
    });
    return { ok, written };
  };

  it('writes into an empty message box', async () => {
    expect(await send(idleScreen())).toEqual({ ok: true, written: ['continue\r'] });
    expect(await send(idleScreen('Try "fix lint errors"'))).toEqual({ ok: true, written: ['continue\r'] });
  });

  it('never answers a menu, adds to a half-typed message, or interrupts a turn', async () => {
    expect(await send(LIMIT_MENU)).toEqual({ ok: false, written: [] });
    expect(await send(idleScreen('wait, first'))).toEqual({ ok: false, written: [] });
    expect(await send(idleScreen(), { working: true })).toEqual({ ok: false, written: [] });
  });

  it('goes through the chat\'s send queue when there is one, once', async () => {
    const actions: string[] = [];
    const queue = (async (_id: string, action: { kind: string; payload?: { originalText: string } }) => {
      actions.push(action.payload?.originalText ?? action.kind);
      return action.kind === 'identity'
        ? { status: 'identity', identity: { queueId: 'q', sendEpoch: 'e' } }
        : { status: 'unknown', message: 'not confirmed' };
    }) as never;
    expect(await send(idleScreen(), { queue })).toEqual({ ok: true, written: [] });
    expect(actions).toEqual(['identity', 'continue']);
  });
});

describe('two chats waiting for the same reset', () => {
  it('sends to each once even when one send takes longer than a tick', async () => {
    let release!: () => void;
    const sends: string[] = [];
    const slow = new Promise<void>((r) => { release = r; });
    const { h, limit, hit, at } = rig({ send: async (id) => { sends.push(id); if (id === 'cc') await slow; return true; } });
    await hit('cc');
    limit.noteTranscript({ type: 'session-error', sessionId: 'nat', uuid: 'n1', timestamp: h.now, data: { text: chatGptLimitMessage('5-hour', iso(RESET)) } });
    await Promise.resolve();
    await limit.action('cc', 'arm');
    await limit.action('nat', 'arm');
    const first = at(RESET + FIRE_GRACE_MS);
    await at(RESET + FIRE_GRACE_MS + 5_000); // the next tick, while the first is still sending
    release();
    await first;
    expect(sends).toEqual(['cc', 'nat']);
  });
});

describe('arming by itself', () => {
  const chatgpt = () => ({ type: 'session-error', sessionId: 'nat', uuid: `u${Math.random()}`, timestamp: NOW, data: { text: chatGptLimitMessage('5-hour', iso(RESET)) } });
  const hitNative = async (r: ReturnType<typeof rig>) => { r.limit.noteTranscript(chatgpt() as never); await r.limit.ready; await Promise.resolve(); };

  it('arms the built-in assistant\'s wait, claims the stop, and sends once', async () => {
    const claim = vi.fn(() => true);
    const r = rig({ mayArm: () => true, claim });
    await hitNative(r);
    expect(r.view('nat')?.phase).toBe('waiting');
    await r.at(RESET + FIRE_GRACE_MS);
    await r.at(RESET + FIRE_GRACE_MS + 5000);
    expect(claim).toHaveBeenCalledWith('nat', true);
    expect(r.h.sent).toEqual(['nat']);
  });

  it('never arms a Claude Code chat by itself', async () => {
    const r = rig({ mayArm: () => true });
    await r.hit();
    expect(r.view()?.phase).toBe('offer');
  });

  it('turns into a button, sending nothing, when the stop may not be claimed', async () => {
    const r = rig({ mayArm: () => true, claim: () => false });
    await hitNative(r);
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual([]);
    expect(r.view('nat')?.phase).toBe('missed');
  });

  it('never re-arms a cancelled wait, even when the same stop is refused again', async () => {
    const r = rig({ mayArm: () => true });
    await hitNative(r);
    await r.limit.action('nat', 'cancel');
    await hitNative(r);
    expect(r.view('nat')?.phase).toBe('offer');
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual([]);
  });

  it('never arms a wait restored after a restart', async () => {
    const r = rig({ mayArm: () => true }, { 'native:nat': RESET });
    await r.limit.ready;
    await r.at(NOW);
    expect(r.view('nat')?.phase).toBe('offer');
  });

  it('is cancelled by Stop', async () => {
    const r = rig({ mayArm: () => true });
    await hitNative(r);
    r.limit.noteTranscript({ type: 'user-interrupt', sessionId: 'nat', uuid: 'i', timestamp: NOW + 1 } as never);
    await r.at(RESET + FIRE_GRACE_MS);
    expect(r.h.sent).toEqual([]);
  });

  it('tells the Inbox when Claude Code is waiting by itself', async () => {
    const noted = vi.fn();
    const r = rig({ noted });
    r.h.screen = 'set to continue automatically at 3:50am\n  Continuing automatically at 3:50am · esc to cancel';
    await r.hit();
    expect(noted).toHaveBeenLastCalledWith('cc', { phase: 'theirs', resetsAt: RESET });
  });
});
