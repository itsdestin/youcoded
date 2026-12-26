// Stopped chats: what is recorded, and above all what may never be sent by itself, or sent twice.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SessionRecords } from '../src/main/session-record';
import { InboxStore } from '../src/main/inbox/inbox-store';
import { InboxService, type InboxServiceDeps, type InboxSession } from '../src/main/inbox/inbox-service';
import { STUCK_AFTER_MS } from '../src/main/inbox/stops';
import { replyFinished } from '../src/main/inbox/cut-off';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-stops-')); vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

let uuid = 0;
async function make(o: { open?: InboxSession[]; finished?: boolean | null } = {}) {
  const records = new SessionRecords({ now: () => Date.now() });
  const open: InboxSession[] = o.open ?? [
    { id: 'n', conversationId: 'n', name: 'Budget', cwd: '/p', provider: 'native' },
    { id: 'c', conversationId: 'conv', name: 'Photos', cwd: '/p', provider: 'claude' },
  ];
  for (const s of open) records.begin(s.id);
  const net = { up: false };
  const screen: Record<string, string> = {};
  const stopped = {
    online: vi.fn(async () => net.up), carryOn: vi.fn(async (_id: string) => true), interrupt: vi.fn(), limit: vi.fn(async () => true),
    limitTyped: vi.fn(), screen: (id: string) => screen[id] ?? null, escape: vi.fn(() => true), replyFinished: vi.fn(async () => o.finished ?? null),
  } satisfies InboxServiceDeps['stopped'];
  const service = new InboxService({
    records, sessions: () => open, store: new InboxStore(path.join(dir, 'inbox.json')), push: () => {},
    reopen: async () => null, send: async () => true, stopped,
  });
  await service.start();
  const event = (s: string, type: string, data: Record<string, unknown> = {}) =>
    records.note(s, 'transcript:event', { type, sessionId: s, uuid: `u${++uuid}`, timestamp: Date.now(), data });
  const offline = (s: string) => event(s, 'session-error', { text: 'No internet connection.', errorCode: 'no-internet', errorKind: 'temporary' });
  const stop = (s: string) => service.snapshot().items.find((i) => i.kind === 'stopped' && i.sessionId === s)?.stop;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { records, open, service, stopped, net, screen, event, offline, stop, pass };
}

describe('recording a stop', () => {
  it('claims offline only when the app\'s own check fails', async () => {
    const a = await make();
    a.net.up = true;
    a.event('c', 'assistant-text', { text: 'API Error: Unable to connect', apiError: 'unknown' });
    await a.pass(10);
    expect(a.stop('c')).toMatchObject({ reason: 'error', action: 'open', detail: 'API Error: Unable to connect' });
    a.net.up = false;
    a.event('c', 'assistant-text', { text: 'API Error: Unable to connect', apiError: 'unknown' });
    await a.pass(10);
    expect(a.stop('c')).toMatchObject({ reason: 'offline' });
  });

  it('never asks about the connection for an account problem, and offers the built-in assistant a retry', async () => {
    const a = await make();
    a.event('n', 'session-error', { text: 'Your key was refused.', errorKind: 'account' });
    await a.pass(10);
    expect(a.stop('n')).toMatchObject({ reason: 'error', action: 'retry', detail: 'Your key was refused.' });
    expect(a.stopped.online).not.toHaveBeenCalled();
  });

  it('keeps the error card through the turn end Claude Code writes after it, and drops it when the chat moves on', async () => {
    const a = await make();
    a.net.up = true;
    a.event('c', 'assistant-text', { text: 'Login expired', apiError: 'authentication_failed' });
    a.event('c', 'turn-complete', { stopReason: 'stop_sequence' });
    expect(a.stop('c')?.reason).toBe('error');
    a.event('c', 'user-message', { text: 'try that again' });
    expect(a.stop('c')).toBeUndefined();
  });

  it('records nothing for a chat the person stopped', async () => {
    const a = await make();
    a.offline('n');
    a.event('n', 'user-interrupt');
    expect(a.stop('n')).toBeUndefined();
  });

  it('keeps a crashed chat\'s card with its name until the tab is closed', async () => {
    const a = await make();
    const [, c] = a.open;
    a.open.splice(1, 1);
    a.records.drop('c');
    a.service.crashed(c);
    expect(a.stop('c')).toMatchObject({ reason: 'crashed', name: 'Photos', action: 'open' });
    a.service.chatClosed('c', 'conv');
    expect(a.stop('c')).toBeUndefined();
  });

  it('shows a quiet terminal only once it has stayed quiet, and Stop it interrupts', async () => {
    const a = await make();
    a.records.note('c', 'session:live', { sessionId: 'c', kind: 'attention', state: 'stuck' });
    await a.pass(STUCK_AFTER_MS - 10_000);
    expect(a.stop('c')).toBeUndefined();
    await a.pass(20_000);
    expect(a.stop('c')).toMatchObject({ reason: 'stuck', action: 'stop' });
    expect(await a.service.stoppedAction(a.service.snapshot().items[0].id, 'stop')).toBe(true);
    expect(a.stopped.interrupt).toHaveBeenCalledWith('c', 'claude');
    expect(a.stopped.carryOn).not.toHaveBeenCalled();
  });
});

describe('carrying on when the connection returns', () => {
  it('waits while offline, then sends once, 30 seconds after it is back', async () => {
    const a = await make();
    a.offline('n');
    await a.pass(5 * 60_000);
    expect(a.stopped.carryOn).not.toHaveBeenCalled();
    a.net.up = true;
    await a.pass(20_000);
    expect(a.stop('n')?.carry?.at).toBeGreaterThan(Date.now());
    await a.pass(60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(1);
    await a.pass(10 * 60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(1);
  });

  it('tries twice, then waits for the person, and a restart does not reset that', async () => {
    const a = await make();
    a.net.up = true;
    for (let i = 0; i < 3; i++) { a.offline('n'); await a.pass(3 * 60_000); }
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(2);
    expect(a.stop('n')).toMatchObject({ action: 'retry', waits: 'tried-twice' });
    await a.service.stop();
    const b = await make();
    b.net.up = true;
    b.offline('n');
    await b.pass(5 * 60_000);
    expect(b.stopped.carryOn).not.toHaveBeenCalled();
  });

  it('counts again after a finished turn or a message from the person, but not after the app\'s own "continue"', async () => {
    const a = await make();
    a.net.up = true;
    for (let i = 0; i < 2; i++) { a.offline('c'); await a.pass(3 * 60_000); a.event('c', 'user-message', { text: 'continue' }); }
    a.offline('c');
    await a.pass(5 * 60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(2);
    a.event('c', 'user-message', { text: 'go on then' });
    a.offline('c');
    await a.pass(3 * 60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(3);
  });

  const refusals: Array<[string, (a: Awaited<ReturnType<typeof make>>) => void]> = [
    ['a changing tool call was cut off', (a) => { a.event('n', 'tool-use', { toolUseId: 't', toolName: 'Bash' }); a.offline('n'); }],
    ['the person cancelled', (a) => { a.offline('n'); void a.service.stoppedAction(a.service.snapshot().items[0].id, 'cancel'); }],
    ['the person pressed Stop', (a) => { a.offline('n'); a.service.interrupted('n'); }],
    ['the person typed since', (a) => { a.offline('n'); a.service.typed('n'); }],
    ['a question is open', (a) => { a.offline('n'); a.records.note('n', 'hook:event', { type: 'PermissionRequest', sessionId: 'n', payload: { _requestId: 'q', tool_name: 'AskUserQuestion', tool_input: {} } }); }],
    ['the reply failed for another reason', (a) => { a.net.up = true; a.event('n', 'session-error', { text: 'Overloaded', errorKind: 'temporary' }); }],
  ];
  it.each(refusals)('never sends when %s', async (_why, arrange) => {
    const a = await make();
    arrange(a);
    a.net.up = true;
    await a.pass(10 * 60_000);
    expect(a.stopped.carryOn).not.toHaveBeenCalled();
  });

  const failures: Array<[string, (a: Awaited<ReturnType<typeof make>>) => void]> = [
    ['a second failed line', (a) => a.offline('n')],
    ['work in between and then a failure', (a) => { a.event('n', 'assistant-text', { text: 'ok' }); a.offline('n'); }],
    ['the plan limit reported after it', (a) => { a.offline('n'); a.service.limitNoted('n', { phase: 'offer', resetsAt: Date.now() + 60_000 }); a.offline('n'); }],
  ];
  it.each(failures)('stays cancelled through %s', async (_what, again) => {
    const a = await make();
    a.offline('n');
    await a.service.stoppedAction(a.service.snapshot().items[0].id, 'cancel');
    again(a);
    expect(a.stop('n')).toMatchObject({ waits: 'cancelled' });
    expect(a.service.carry.mayArm('n')).toBe(false);
    expect(a.service.carry.claim('n', true)).toBeNull();
    a.net.up = true;
    await a.pass(10 * 60_000);
    expect(a.stopped.carryOn).not.toHaveBeenCalled();
  });

  it.each([['a message from the person', 'user-message'], ['a finished turn', 'turn-complete']])('starts fresh after %s', async (_what, type) => {
    const a = await make();
    a.offline('n');
    await a.service.stoppedAction(a.service.snapshot().items[0].id, 'cancel');
    a.event('n', 'assistant-text', { text: 'ok' });
    a.event('n', type, { text: 'try once more' });
    a.offline('n');
    a.net.up = true;
    await a.pass(3 * 60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(1);
  });

  it('arming the wait again is the person lifting their cancel', async () => {
    const a = await make();
    a.service.limitNoted('n', { phase: 'waiting', resetsAt: Date.now() + 60_000 });
    a.service.limitNoted('n', { phase: 'offer', resetsAt: Date.now() + 60_000 }); // Cancel
    expect(a.service.carry.mayArm('n')).toBe(false);
    a.service.limitNoted('n', { phase: 'waiting', resetsAt: Date.now() + 60_000 });
    expect(a.service.carry.mayArm('n')).toBe(true);
  });

  it('pressing Continue is not cancelling, though it goes through the typing route', async () => {
    const a = await make();
    a.stopped.limitTyped.mockImplementation((id: string) => a.service.typed(id));
    a.event('c', 'session-error', { text: 'cut', errorCode: 'cut-off' });
    a.stopped.carryOn.mockResolvedValueOnce(false);
    const id = a.service.snapshot().items[0].id;
    expect(await a.service.stoppedAction(id, 'continue')).toBe(false);
    expect(a.service.carry.mayArm('c')).toBe(true);
    expect(await a.service.stoppedAction(id, 'continue')).toBe(true);
    expect(a.service.carry.mayArm('c')).toBe(true);
  });

  it('still carries on when the call cut off only looked', async () => {
    const a = await make();
    a.event('n', 'tool-use', { toolUseId: 't', toolName: 'Read' });
    a.offline('n');
    a.net.up = true;
    await a.pass(3 * 60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(1);
  });

  it('keeps a send that was refused on the card, uncounted, and does not repeat it', async () => {
    const a = await make();
    a.stopped.carryOn.mockResolvedValue(false);
    a.offline('n');
    a.net.up = true;
    await a.pass(10 * 60_000);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(1);
    expect(a.stop('n')).toMatchObject({ waits: 'unsent', action: 'retry' });
    expect(a.service.carry.triesOf('n')).toBe(0);
  });

  it('sends once when the button is pressed twice', async () => {
    const a = await make();
    a.net.up = true;
    a.event('n', 'session-error', { text: 'Overloaded', errorKind: 'temporary' });
    await a.pass(10);
    const id = a.service.snapshot().items[0].id;
    const both = await Promise.all([a.service.stoppedAction(id, 'retry'), a.service.stoppedAction(id, 'retry')]);
    expect(both).toEqual([true, true]);
    expect(await a.service.stoppedAction(id, 'retry')).toBe(true); // a second screen, a moment later
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(1);
  });

  it('a press that did not send stays pressable, and one never pressed reads as not done', async () => {
    const a = await make();
    a.net.up = true;
    a.stopped.carryOn.mockResolvedValueOnce(false);
    a.event('n', 'session-error', { text: 'Overloaded', errorKind: 'temporary' });
    await a.pass(10);
    const id = a.service.snapshot().items[0].id;
    expect(await a.service.stoppedAction(id, 'retry')).toBe(false);
    expect(await a.service.stoppedAction(id, 'retry')).toBe(true);
    expect(await a.service.stoppedAction('stop:n:1', 'retry')).toBe(false);
    expect(await a.service.stoppedAction(id, 'cancel')).toBe(false);
    expect(a.stopped.carryOn).toHaveBeenCalledTimes(2);
  });

  it('lets only one of the limit timer and this send for a chat', async () => {
    const a = await make();
    a.offline('n');
    a.service.limitNoted('n', { phase: 'waiting', resetsAt: Date.now() + 60_000 });
    a.net.up = true;
    await a.pass(5 * 60_000);
    expect(a.stopped.carryOn).not.toHaveBeenCalled(); // it is a limit stop now, the timer's
    expect(a.service.carry.claim('n', true)).not.toBeNull();
    expect(a.stop('n')).toBeUndefined();
  });

  it('sends a missed limit once however often it is pressed, and lights no dot while one carries on', async () => {
    const a = await make();
    a.service.limitNoted('n', { phase: 'waiting', resetsAt: Date.now() + 60_000 });
    expect(a.service.snapshot().dot).toBe(false);
    a.service.limitNoted('n', { phase: 'missed', resetsAt: Date.now() - 60_000 });
    expect(a.service.snapshot().dot).toBe(true);
    const id = a.service.snapshot().items[0].id;
    expect(await Promise.all([a.service.stoppedAction(id, 'continue'), a.service.stoppedAction(id, 'continue')])).toEqual([true, true]);
    expect(await a.service.stoppedAction(id, 'continue')).toBe(true);
    expect(a.stopped.limit).toHaveBeenCalledTimes(1);
    expect(a.stopped.carryOn).not.toHaveBeenCalled();
  });

  it('refuses the limit timer an automatic send over an open ask or a cut-off change', async () => {
    const a = await make();
    a.event('n', 'tool-use', { toolUseId: 't', toolName: 'Write' });
    a.offline('n');
    a.service.limitNoted('n', { phase: 'waiting', resetsAt: Date.now() + 60_000 });
    expect(a.service.carry.mayArm('n')).toBe(false);
    expect(a.service.carry.claim('n', true)).toBeNull();
  });
});

describe('Claude Code waiting for its own limit reset', () => {
  it('cancels with Esc only while its footer offers that', async () => {
    const a = await make();
    a.net.up = true;
    a.screen.c = '  ⚠ Usage limit reached\n    Continuing automatically at 4:34pm · esc to cancel';
    a.service.limitNoted('c', { phase: 'theirs' });
    const id = a.service.snapshot().items[0].id;
    expect(a.stop('c')).toMatchObject({ action: 'cancel', carry: { by: 'claude' } });
    expect(await a.service.stoppedAction(id, 'cancel')).toBe(true);
    expect(a.stopped.escape).toHaveBeenCalledTimes(1);
    expect(a.stop('c')).toMatchObject({ action: 'continue', waits: 'cancelled' });
    await a.pass(60 * 60_000);
    expect(a.stopped.carryOn).not.toHaveBeenCalled();
  });
});

describe('a chat YouCoded closed while it was working', () => {
  const claude: InboxSession[] = [{ id: 'c', conversationId: 'conv', name: 'Photos', cwd: '/p', provider: 'claude' }];
  async function quitWhileWorking() {
    const a = await make({ open: claude });
    a.event('c', 'user-message', { text: 'sort the photos' });
    a.service.refresh();
    await a.service.stop();
  }

  it('says so once it is reopened, when the conversation has no ending', async () => {
    await quitWhileWorking();
    const b = await make({ open: claude, finished: false });
    b.service.refresh();
    await b.pass(200);
    expect(b.stop('c')).toMatchObject({ reason: 'cut-off', appClosed: true, action: 'continue' });
    await b.pass(10 * 60_000);
    expect(b.stopped.carryOn).not.toHaveBeenCalled();
  });

  it.each([[true], [null]])('says nothing when the file answers %s', async (finished) => {
    await quitWhileWorking();
    const b = await make({ open: claude, finished });
    b.service.refresh();
    await b.pass(200);
    expect(b.stop('c')).toBeUndefined();
  });

  it.each([['with its chats still listed', false], ['after the closing window ended its chats', true]])('marks a mid-reply chat when the app quits %s', async (_how, ended) => {
    const open = [...claude];
    const a = await make({ open });
    a.event('c', 'user-message', { text: 'sort the photos' });
    a.service.refresh();
    if (ended) { a.records.drop('c'); open.length = 0; }
    await a.service.stop();
    const b = await make({ open: claude, finished: false });
    b.service.refresh();
    await b.pass(200);
    expect(b.stop('c')).toMatchObject({ reason: 'cut-off', appClosed: true });
  });

  it('keeps the mark when the list was redrawn between the window ending its chats and the quit', async () => {
    const open = [...claude];
    const a = await make({ open });
    a.event('c', 'user-message', { text: 'sort the photos' });
    a.service.refresh();
    a.records.drop('c');
    open.length = 0;
    await a.pass(500);
    await a.service.stop();
    const b = await make({ open: claude, finished: false });
    b.service.refresh();
    await b.pass(200);
    expect(b.stop('c')).toMatchObject({ reason: 'cut-off' });
  });

  it('marks nothing for a chat the person closed while it was working', async () => {
    const open = [...claude];
    const a = await make({ open });
    a.event('c', 'user-message', { text: 'sort the photos' });
    a.service.refresh();
    a.records.drop('c');
    open.length = 0;
    a.service.chatClosed('c', 'conv');
    await a.pass(500);
    await a.service.stop();
    const b = await make({ open: claude, finished: false });
    b.service.refresh();
    await b.pass(200);
    expect(b.stop('c')).toBeUndefined();
  });

  it('says nothing for a chat that had finished', async () => {
    const a = await make({ open: claude });
    a.event('c', 'user-message', { text: 'sort the photos' });
    a.service.refresh();
    a.event('c', 'turn-complete');
    a.service.refresh();
    await a.service.stop();
    const b = await make({ open: claude, finished: false });
    b.service.refresh();
    await b.pass(200);
    expect(b.stop('c')).toBeUndefined();
  });

  it('reads the end of a Claude Code conversation', async () => {
    const file = path.join(dir, 't.jsonl');
    const line = (o: object) => JSON.stringify(o);
    const user = line({ type: 'user', message: { content: 'hi' } });
    const reply = (stop_reason: string | null) => line({ type: 'assistant', message: { model: 'claude', stop_reason } });
    const placeholder = line({ type: 'assistant', message: { model: '<synthetic>', stop_reason: 'stop_sequence' } });
    for (const [lines, ended] of [[[user], false], [[user, reply('tool_use')], false], [[user, reply('end_turn')], true], [[user, placeholder], false], [[], null]] as const) {
      fs.writeFileSync(file, lines.join('\n'));
      expect(await replyFinished(file)).toBe(ended);
    }
    expect(await replyFinished(path.join(dir, 'missing.jsonl'))).toBeNull();
  });
});
