import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SessionRecords } from '../src/main/session-record';
import { InboxStore } from '../src/main/inbox/inbox-store';
import { InboxService, type InboxServiceDeps, type InboxSession } from '../src/main/inbox/inbox-service';
import type { InboxSnapshot } from '../src/shared/inbox-types';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-')); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

const hook = (sessionId: string, type: string, payload: Record<string, unknown>) => ({ type, sessionId, payload, timestamp: 1 });
const QUESTION = { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] };
const askQ = (s: string, id = 'q1', input: unknown = QUESTION) => hook(s, 'PermissionRequest', { _requestId: id, tool_name: 'AskUserQuestion', tool_input: input });
const askP = (s: string, id = 'p1', command = 'ls') => hook(s, 'PermissionRequest', { _requestId: id, tool_name: 'Bash', tool_input: { command } });
const answerWith = (answers: Record<string, string>) => ({ decision: { behavior: 'allow', updatedInput: { ...QUESTION, answers } } });

let sentCount = 0;
async function make(o: { open?: InboxSession[]; now?: number; over?: Partial<InboxServiceDeps> } = {}) {
  const clock = { now: o.now ?? 1000 };
  const records = new SessionRecords({ now: () => clock.now });
  const open: InboxSession[] = o.open ?? [{ id: 's1', conversationId: 'c1', name: 'Paint', cwd: '/p', provider: 'claude' }];
  for (const s of open) records.begin(s.id);
  const pushed: InboxSnapshot[] = [];
  const store = new InboxStore(path.join(dir, 'inbox.json'));
  /** What a chat does with a sent message: it appears in its transcript. */
  const arrive = (sessionId: string, text: string) =>
    records.note(sessionId, 'transcript:event', { type: 'user-message', sessionId, uuid: `sent-${++sentCount}`, timestamp: clock.now, data: { text } });
  const service = new InboxService({
    records, sessions: () => open, store,
    push: (s) => pushed.push(s),
    reopen: vi.fn(async () => 's9'),
    send: vi.fn(async (sessionId: string, _provider: string, text: string) => { arrive(sessionId, text); return true; }),
    confirmMs: 20,
    now: () => clock.now,
    stopped: { online: async () => true, carryOn: async () => false, interrupt: () => {}, limit: async () => false, limitTyped: () => {}, screen: () => null, escape: () => false, replyFinished: async () => null },
    ...o.over,
  });
  await service.start();
  const note = (s: string, event: any, type = 'hook:event') => records.note(s, type, event);
  return { clock, records, open, pushed, store, service, note, arrive };
}
/** The app closed and opened again: same file, no chats. */
async function restart(over: Partial<InboxServiceDeps> = {}, open: InboxSession[] = []) {
  return make({ open, now: 5000, over });
}
async function askThenQuit(event = askQ('s1')) {
  const a = await make();
  a.note('s1', event);
  a.service.refresh();
  await a.service.stop();
  a.records.drop('s1');
  return a;
}

describe('the Inbox service', () => {
  it('pushes after a short wait, and only when something changed', async () => {
    vi.useFakeTimers();
    const a = await make();
    a.pushed.length = 0;
    a.note('s1', askP('s1'));
    expect(a.pushed).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(a.pushed.at(-1)!.items.map((i) => i.id)).toEqual(['p1']);
    const n = a.pushed.length;
    a.note('s1', askP('s1')); // re-announced
    await vi.advanceTimersByTimeAsync(100);
    expect(a.pushed).toHaveLength(n);
  });

  it('keeps the first sighting as the waiting time across re-announcements', async () => {
    const a = await make();
    a.note('s1', askP('s1'));
    a.service.refresh();
    a.clock.now = 9000;
    a.note('s1', askP('s1'));
    expect(a.service.snapshot().items[0].waitingSince).toBe(1000);
  });

  it('tells answered from closed', async () => {
    const a = await make();
    a.note('s1', askP('s1', 'done'));
    a.note('s1', hook('s1', 'PermissionResolved', { _requestId: 'done' }));
    // App timeout: the expiry is told first, the resolution a moment later.
    a.note('s1', askP('s1', 'timeout'));
    a.note('s1', hook('s1', 'PermissionExpired', { _requestId: 'timeout', _reason: 'app-timeout' }));
    a.note('s1', hook('s1', 'PermissionResolved', { _requestId: 'timeout' }));
    // A cancelled native ask: resolved first, then expired.
    a.note('s1', askP('s1', 'cancel'));
    a.note('s1', hook('s1', 'PermissionResolved', { _requestId: 'cancel' }));
    a.note('s1', hook('s1', 'PermissionExpired', { _requestId: 'cancel' }));
    a.service.noteAnswered('pressed');
    expect(a.service.snapshot().closed).toEqual({ done: 'answered', timeout: 'closed', cancel: 'closed', pressed: 'answered' });
    a.clock.now += 11 * 60_000;
    expect(a.service.snapshot().closed).toEqual({});
  });

  it('snoozes one item, saves it, and unsnoozes', async () => {
    const a = await make();
    a.note('s1', askP('s1'));
    expect(a.service.snooze('p1', 500)).toBe(false);
    expect(a.service.snooze('nope', 9999)).toBe(false);
    expect(a.service.snooze('p1', 9999)).toBe(true);
    expect(a.service.snapshot()).toMatchObject({ dot: false });
    await a.store.flush();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8')).snoozes).toEqual({ p1: 9999 });
    expect(a.service.unsnooze('p1')).toBe(true);
    expect(a.service.snapshot().dot).toBe(true);
  });

  it('a question survives a restart with its id, its time and its snooze', async () => {
    const a = await make();
    a.note('s1', askQ('s1'));
    a.service.refresh();
    a.service.snooze('q1', 99_999);
    await a.service.stop();
    a.records.drop('s1');
    const b = await restart();
    const item = b.service.snapshot().items[0];
    expect(item).toMatchObject({ id: 'q1', kind: 'question', saved: true, sessionId: null, name: 'Paint', waitingSince: 1000, snoozedUntil: 99_999 });
    expect((item.ask!.payload.tool_input as any).questions[0].question).toBe('Which colour?');
  });

  it('nothing that happens while quitting erases a saved question', async () => {
    const a = await make();
    a.note('s1', askQ('s1'));
    a.service.refresh();
    await a.service.stop();
    a.note('s1', hook('s1', 'PermissionResolved', { _requestId: 'q1' }));
    a.service.refresh();
    expect((await restart()).service.snapshot().items).toHaveLength(1);
  });

  it('forgets an ask that was dealt with while its chat stayed open', async () => {
    const a = await make();
    a.note('s1', askQ('s1'));
    a.service.refresh();
    a.note('s1', hook('s1', 'PermissionResolved', { _requestId: 'q1' }));
    a.service.refresh();
    a.records.drop('s1');
    expect(a.service.snapshot().items).toEqual([]);
  });

  it('a chat that closed by itself keeps its question; one the person closed does not', async () => {
    const a = await make();
    a.note('s1', askQ('s1'));
    a.service.refresh();
    a.records.drop('s1');
    a.open.length = 0;
    expect(a.service.snapshot().items[0]).toMatchObject({ saved: true, sessionId: null });
    a.service.chatClosed('s1', 'c1');
    expect(a.service.snapshot().items).toEqual([]);
  });

  it('typing in the reopened chat, or the same question asked again, retires the saved one', async () => {
    await askThenQuit();
    const b = await restart({}, [{ id: 's2', conversationId: 'c1', name: 'Paint', cwd: '/p', provider: 'claude' }]);
    expect(b.service.snapshot().items.find((i) => i.saved)).toMatchObject({ sessionId: 's2' });
    b.note('s2', { type: 'user-message', sessionId: 's2', uuid: 'u', timestamp: 5000, data: { text: 'never mind' } }, 'transcript:event');
    expect(b.service.snapshot().items.filter((i) => i.saved)).toEqual([]);

    await b.store.flush();
    await askThenQuit(askQ('s1', 'q2'));
    const c = await restart({}, [{ id: 's3', conversationId: 'c1', name: 'Paint', cwd: '/p', provider: 'claude' }]);
    c.note('s3', askQ('s3', 'q3'));
    expect(c.service.snapshot().items.map((i) => i.id)).toEqual(['q3']);
  });

  it('saves no command text of a permission beyond its one line, and strips keys', async () => {
    const key = `sk-ant-${'a'.repeat(30)}`;
    const a = await make();
    a.note('s1', askP('s1', 'p1', `curl -H ${key} ${'x'.repeat(500)}`));
    a.note('s1', askQ('s1', 'q1', { questions: [{ question: `Use ${key}?`, options: [] }] }));
    await a.service.stop();
    const text = fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8');
    expect(text).not.toContain(key);
    expect(text).not.toContain('x'.repeat(200));
  });

  it('answering a saved question reopens the chat and sends the question and answer', async () => {
    await askThenQuit();
    const b = await restart();
    await expect(b.service.answerSaved('q1', answerWith({ 'Which colour?': 'Red' }))!).resolves.toBe(true);
    const deps = (b.service as any).deps as InboxServiceDeps;
    expect(deps.reopen).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'c1', cwd: '/p', provider: 'claude' }));
    expect(deps.send).toHaveBeenCalledWith('s9', 'claude', 'Answering a question you asked before the app restarted. "Which colour?" My answer: Red');
    expect(b.service.snapshot()).toMatchObject({ items: [], closed: { q1: 'answered' } });
  });

  it('a chat already open is used as it is, and a double press sends once', async () => {
    await askThenQuit();
    const b = await restart({}, [{ id: 's2', conversationId: 'c1', name: 'Paint', cwd: '/p', provider: 'claude' }]);
    const deps = (b.service as any).deps as InboxServiceDeps;
    const one = b.service.answerSaved('q1', answerWith({ 'Which colour?': 'Blue' }))!;
    const two = b.service.answerSaved('q1', answerWith({ 'Which colour?': 'Red' }))!;
    await expect(Promise.all([one, two])).resolves.toEqual([true, false]);
    expect(deps.reopen).not.toHaveBeenCalled();
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(b.service.snapshot().closed).toEqual({ q1: 'answered' }); // so the second screen says "Already answered"
  });

  it('the same answer pressed twice reads as sent on both', async () => {
    await askThenQuit();
    const b = await restart();
    const press = () => b.service.answerSaved('q1', answerWith({ 'Which colour?': 'Blue' }))!;
    await expect(Promise.all([press(), press()])).resolves.toEqual([true, true]);
    expect((b.service as any).deps.send).toHaveBeenCalledTimes(1);
  });

  it('a send that never shows up in the chat is not counted as sent, and is not typed again at once', async () => {
    await askThenQuit();
    const send = vi.fn(async () => true); // queued, or typed with Enter withheld
    const b = await restart({ send }, [{ id: 's2', conversationId: 'c1', name: 'Paint', cwd: '/p', provider: 'claude' }]);
    const press = () => b.service.answerSaved('q1', answerWith({ 'Which colour?': 'Red' }))!;
    await expect(press()).resolves.toBe(false);
    expect(b.service.snapshot()).toMatchObject({ items: [{ id: 'q1', saved: true }], closed: {} });
    await expect(press()).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    b.clock.now += 60_000;
    await expect(press()).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    // It turns up after all: the card goes, and a press on a stale one is told it was answered.
    b.arrive('s2', 'Answering a question you asked before the app restarted. "Which colour?" My answer: Red');
    expect(b.service.snapshot().items.filter((i) => i.saved)).toEqual([]);
    expect(b.service.snapshot().closed).toEqual({ q1: 'answered' });
  });

  it('a failed send keeps the question and says no', async () => {
    await askThenQuit();
    const b = await restart({ send: async () => false });
    await expect(b.service.answerSaved('q1', answerWith({ 'Which colour?': 'Red' }))!).resolves.toBe(false);
    expect(b.service.snapshot().items).toHaveLength(1);
  });

  it('declining a saved question drops it without opening anything; a saved permission cannot be answered', async () => {
    await askThenQuit();
    const b = await restart();
    await expect(b.service.answerSaved('q1', { decision: { behavior: 'deny' } })!).resolves.toBe(true);
    expect(b.service.snapshot().items).toEqual([]);
    await b.store.flush();
    await askThenQuit(askP('s1'));
    const c = await restart();
    await expect(c.service.answerSaved('p1', { decision: { behavior: 'allow' } })!).resolves.toBe(false);
    expect(c.service.snapshot().items).toHaveLength(1);
  });

  it('leaves a live ask to the ordinary answer path', async () => {
    const a = await make();
    a.note('s1', askQ('s1'));
    a.service.refresh();
    expect(a.service.answerSaved('q1', answerWith({}))).toBeNull();
    expect(a.service.answerSaved('unknown', answerWith({}))).toBeNull();
  });

  it('sets a damaged file aside and starts empty', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), '{nope');
    const a = await make();
    expect(a.service.snapshot().items).toEqual([]);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('inbox.json.damaged-'))).toBe(true);
  });
});

describe('being away', () => {
  const DAY = 86_400_000;
  const stored = (lastHereAt: number) => fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ snoozes: {}, asks: {}, lastHereAt }));

  it('shows nothing on a first run, or after a short gap', async () => {
    const a = await make({ now: 10 * DAY });
    a.service.here();
    expect(a.service.snapshot().away).toBeUndefined();
    a.clock.now += 3 * DAY - 1;
    a.service.here();
    expect(a.service.snapshot().away).toBeUndefined();
  });

  it('reads the old time before writing the new one, and keeps the card until it is started or closed', async () => {
    stored(DAY);
    const a = await make({ now: 36 * DAY });
    expect(a.service.snapshot().away).toEqual({ since: DAY }); // there before any input
    a.service.here();
    a.clock.now += 60_000;
    a.service.here();
    expect(a.service.snapshot().away).toEqual({ since: DAY, back: 36 * DAY });
    await a.service.stop();
    const b = await make({ now: 37 * DAY });
    b.service.here();
    expect(b.service.snapshot().away).toEqual({ since: DAY, back: 36 * DAY });
    b.service.here(true);
    expect(b.service.snapshot().away).toBeUndefined();
  });

  it('notices three days of no input while the app stayed open', async () => {
    const a = await make({ now: DAY });
    a.service.here();
    a.clock.now = 4 * DAY;
    a.service.here();
    expect(a.service.snapshot().away).toEqual({ since: DAY, back: 4 * DAY });
  });

  it('does not take an input before the saved time has been read', () => {
    const service = new InboxService({ store: new InboxStore(path.join(dir, 'x.json')), records: {}, sessions: () => [], stopped: {} } as unknown as InboxServiceDeps);
    expect(service.here()).toBe(false);
  });
});
