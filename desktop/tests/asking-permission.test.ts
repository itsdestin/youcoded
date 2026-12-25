// The assistant asks the person before acting (PermissionBroker): a question goes out, the answer comes back,
// and every way a question can end (answered, canceled, re-announced, replayed) leaves the screen and the
// remote phone buffer consistent. SAFETY code: each "must NOT be accepted" row below is a refusal.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PermissionBroker, ASK_REANNOUNCE_MS } from '../src/main/harness/permission-broker';
import { declinedNote, declinedResult } from '../src/shared/declined-result';
import { notRunKind } from '../src/shared/tool-result-words';

/** One broker plus everything it announced; ask() hands back the pending answer and the id the card carries. */
function rig() {
  const broker = new PermissionBroker();
  const emitted: any[] = [];
  broker.on('hook-event', (e) => emitted.push(e));
  const requests = () => emitted.filter((e) => e.type === 'PermissionRequest');
  const ask = (req: Record<string, unknown> = {}) => {
    const p = broker.ask({ sessionId: 's1', toolName: 'Bash', toolInput: {}, denyListed: false, ...req } as any);
    return { p, id: requests().at(-1).payload._requestId as string };
  };
  const types = () => emitted.map((e) => e.type);
  return { broker, emitted, requests, ask, types };
}

describe('a question goes out and the answer comes back', () => {
  it('turns a typed note into the reason the assistant reads, for a No only', async () => {
    const { broker, ask } = rig();
    const answer = (decision: object) => { const a = ask(); broker.respond(a.id, { decision }); return a.p; };
    const said = await answer({ behavior: 'deny', note: 'use the other folder' });
    expect(said).toMatchObject({ behavior: 'deny', dismissed: true, message: declinedResult('use the other folder') });
    expect(notRunKind((said as any).message)).toBe('refused');
    expect(declinedNote((said as any).message)).toBe('use the other folder');
    expect(((await answer({ behavior: 'deny', note: { a: 1 } })) as any).message).toBeUndefined();
    expect(((await answer({ behavior: 'allow', note: 'x' })) as any).message).toBeUndefined();
  });

  it('emits a hook-shaped request, resolves on respond(), and announces the question as resolved', async () => {
    const { broker, emitted, ask } = rig();
    const { p, id } = ask({ toolInput: { command: 'npm test' } });
    expect(emitted[0]).toMatchObject({ type: 'PermissionRequest', sessionId: 's1' });
    expect(emitted[0].payload.tool_name).toBe('Bash');
    expect(id).toMatch(/^native-/); // must not collide with Claude Code hook ids
    expect(broker.respond(id, { behavior: 'allow' })).toBe(true);
    await expect(p).resolves.toMatchObject({ behavior: 'allow' });
    // The phone's replay buffer purges by this signal; without it a reconnect replays a dead question.
    const resolved = emitted.filter((e) => e.type === 'PermissionResolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ sessionId: 's1', payload: { _requestId: id } });
  });

  it('an unknown id is refused and announces nothing (lets the Claude Code relay take it)', () => {
    const { broker, emitted } = rig();
    expect(broker.respond('hook-123', { behavior: 'allow' })).toBe(false);
    expect(emitted).toHaveLength(0);
  });

  it('unwraps the real card decision shape; Always-allow only survives an ALLOW', async () => {
    const a = rig();
    const allow = a.ask({ denyListed: true });
    a.broker.respond(allow.id, { decision: { behavior: 'allow' }, updatedPermissions: ['Bash(npm test)'] });
    await expect(allow.p).resolves.toMatchObject({ behavior: 'allow', always: true });
    // A denied tool must never persist an allow rule.
    const deny = a.ask();
    a.broker.respond(deny.id, { decision: { behavior: 'deny' }, updatedPermissions: ['Bash(rm)'] });
    const d = await deny.p;
    expect(d.behavior).toBe('deny');
    expect(d.always).toBeFalsy();
    // An allow with an EMPTY permissions list is a plain one-time yes, not an always-allow.
    const once = a.ask();
    a.broker.respond(once.id, { decision: { behavior: 'allow' }, updatedPermissions: [] });
    expect((await once.p).always).toBe(false);
  });

  it('marks a human deny as dismissed, only on a deny and never on a cancel', async () => {
    // respond() is the only path a person's answer travels; the driver ends the turn on a dismissed question.
    const { broker, ask } = rig();
    const denied = ask({ toolName: 'AskUserQuestion' });
    broker.respond(denied.id, { decision: { behavior: 'deny' } });
    expect((await denied.p).dismissed).toBe(true);
    const allowed = ask({ toolName: 'AskUserQuestion' });
    broker.respond(allowed.id, { decision: { behavior: 'allow' } });
    expect((await allowed.p).dismissed).toBeFalsy();
    const canceled = ask({ toolName: 'AskUserQuestion' });
    broker.cancelSession('s1');
    const c = await canceled.p;
    expect(c.behavior).toBe('canceled');
    expect(c.dismissed).toBeFalsy(); // an interrupt is not a dismissal
  });

  it('passes answers through untouched and does not mistake them for an always-allow', async () => {
    const { broker, ask } = rig();
    const questions = [{ question: 'Same?' }, { question: 'Same?' }];
    const { p, id } = ask({ toolName: 'AskUserQuestion', toolInput: { questions } });
    const updatedInput = { questions, answers: { 'Same?': 'second' }, orderedAnswers: [{ answer: 'first', note: 'a' }, { answer: 'second' }] };
    broker.respond(id, { decision: { behavior: 'allow', updatedInput } });
    const d = await p;
    expect(d.updatedInput).toEqual(updatedInput);
    expect(d.always).toBe(false);
  });

  it('carries permissionMode and floorStop on the payload only when the caller set them', () => {
    const { emitted, ask } = rig();
    ask({ toolInput: { command: 'rm -rf ~' }, denyListed: true, floorStop: 'removal', permissionMode: 'full-auto' });
    ask({ toolInput: { command: 'ls' } });
    expect(emitted[0].payload).toMatchObject({ floorStop: 'removal', permissionMode: 'full-auto' });
    expect('floorStop' in emitted[1].payload).toBe(false);
    expect('permissionMode' in emitted[1].payload).toBe(false);
  });
});

describe('a session-wide grant is only honoured on the ask that is allowed to carry one', () => {
  /** Ask, answer "allow" with the given extra fields, return what the broker resolved. */
  async function answered(request: Record<string, unknown>, extra: Record<string, unknown>) {
    const { broker, ask } = rig();
    const { p, id } = ask(request);
    broker.respond(id, { decision: { behavior: 'allow' }, ...extra });
    return (await p) as any;
  }
  const edit = { toolName: 'Edit', external: true, permissionMode: 'full-auto' };

  it.each([
    ['a main assistant outside-file edit in full auto', edit, true],
    ['an edit inside the project', { ...edit, external: false }, false],
    ['an outside edit in ask mode', { ...edit, permissionMode: 'ask' }, false],
    ['an outside edit raised by a helper', { ...edit, raisedBy: 'child' }, false],
  ])('external-edit grant for session: %s', async (_n, request, accepted) => {
    const r = await answered(request, { allowExternalEditsForSession: true });
    expect(r.allowExternalEditsForSession === true).toBe(accepted);
  });

  it.each([
    ['a read of an outside file\'s comments', { toolName: 'ReadFileComments', external: true }, true],
    ['an add-comment in full auto', { toolName: 'AddComment', external: true, permissionMode: 'full-auto' }, true],
    ['a comment ask inside the project', { toolName: 'ReadFileComments', external: false }, false],
    ['a non-comment tool', { toolName: 'Edit', external: true }, false],
    ['a comment ask raised by a helper', { toolName: 'ReadFileComments', external: true, raisedBy: 'child' }, false],
  ])('outside-comments grant for this chat: %s', async (_n, request, accepted) => {
    const r = await answered(request, { allowOutsideCommentsForSession: true });
    expect(r.allowOutsideCommentsForSession === true).toBe(accepted);
  });

  it.each(['command', 'full-auto', 'session'] as const)('admin selector %s is accepted only on an allowed admin ask', async (scope) => {
    for (const [toolName, command, floorStop, behavior, accepted] of [
      ['Bash', 'sudo true', 'admin', 'allow', true],
      ['Bash', 'sudo true', undefined, 'allow', true],
      ['Bash', 'sudo true', 'admin', 'deny', false],
      ['Bash', 'npm test', undefined, 'allow', false],
      ['Write', 'sudo true', undefined, 'allow', false],
      ['Bash', 'sudo cat ~/.ssh/id_rsa', 'secret-path', 'allow', false],
    ] as const) {
      const { broker, ask } = rig();
      const { p, id } = ask({ toolName, toolInput: { command }, floorStop, denyListed: true });
      broker.respond(id, { decision: { behavior }, adminApprovalScope: scope });
      expect(((await p) as any).adminApprovalScope, `${toolName} ${command} ${floorStop} ${behavior}`).toBe(accepted ? scope : undefined);
    }
  });

  it('ignores an invalid admin selector instead of widening approval', async () => {
    const r = await answered({ toolInput: { command: 'sudo true' }, floorStop: 'admin', denyListed: true }, { adminApprovalScope: '*' });
    expect(r.adminApprovalScope).toBeUndefined();
  });

  it('a stored grant is wide only for the literal "wide"; anything else fails narrow', async () => {
    // The value is persisted, so a renderer that could widen its own grant by sending junk would write the top precedence layer.
    const wide = await answered({}, { updatedPermissions: ['x'], grantScope: 'wide' });
    expect(wide).toMatchObject({ always: true, grantScope: 'wide' });
    expect(await answered({}, { updatedPermissions: ['x'], grantScope: 'folder' })).toMatchObject({ grantScope: 'folder' });
    for (const bad of [undefined, 'WIDE', 'tool-wide', 42, { scope: 'wide' }, null]) {
      expect(await answered({}, { updatedPermissions: ['x'], grantScope: bad }), String(bad)).toMatchObject({ grantScope: 'exact' });
    }
  });
});

describe('a question that is cancelled, or belongs to a helper', () => {
  it('cancelAll() cancels every open ask in every session and expires each card', async () => {
    const { broker, emitted, ask } = rig();
    const a = ask({ sessionId: 's1' });
    const b = ask({ sessionId: 's2', toolName: 'Edit' });
    broker.cancelAll();
    await expect(a.p).resolves.toMatchObject({ behavior: 'canceled' });
    await expect(b.p).resolves.toMatchObject({ behavior: 'canceled' });
    for (const type of ['PermissionExpired', 'PermissionResolved']) {
      expect(emitted.filter((e) => e.type === type).map((e) => e.sessionId).sort()).toEqual(['s1', 's2']);
    }
  });

  it('cancelSession() resolves then expires, in that order, and the id is gone afterwards', async () => {
    const { broker, types, ask } = rig();
    const { p, id } = ask({ toolName: 'Edit' });
    broker.cancelSession('s1');
    await expect(p).resolves.toMatchObject({ behavior: 'canceled' });
    // Order matters: purging the buffer by request id would also scrub an Expired event emitted first.
    expect(types().indexOf('PermissionResolved')).toBeLessThan(types().indexOf('PermissionExpired'));
    expect(broker.respond(id, { behavior: 'allow' })).toBe(false);
  });

  it('a routed helper ask: waiting state, ownOnly keeps it, child id or parent teardown cancels it, a stranger does not', async () => {
    const { broker, emitted, ask } = rig();
    const routed = () => ask({ sessionId: 'parent-1', denyListed: true, raisedBy: 'child-1' });

    expect(broker.isWaitingOnUser('child-1')).toBe(false);
    const first = routed();
    expect(broker.isWaitingOnUser('child-1')).toBe(true);
    expect(broker.isWaitingOnUser('child-2')).toBe(false);
    expect(broker.isWaitingOnUser('parent-1')).toBe(false);

    // An unrelated session's teardown leaves it open; it can still be answered.
    broker.cancelSession('someone-else');
    expect(broker.respond(first.id, { behavior: 'allow' })).toBe(true);
    await expect(first.p).resolves.toMatchObject({ behavior: 'allow' });
    expect(broker.isWaitingOnUser('child-1')).toBe(false);

    // Stop (ownOnly) cancels the parent's own ask but keeps the helper's; the helper's own id still cancels it.
    const child = routed();
    let childDone = false;
    void child.p.then(() => { childDone = true; });
    const own = ask({ sessionId: 'parent-1', toolName: 'Write' });
    broker.cancelSession('parent-1', { ownOnly: true });
    await expect(own.p).resolves.toMatchObject({ behavior: 'canceled' });
    await Promise.resolve();
    expect(childDone).toBe(false);
    expect(broker.isWaitingOnUser('child-1')).toBe(true);
    broker.cancelSession('child-1', { ownOnly: true });
    await expect(child.p).resolves.toMatchObject({ behavior: 'canceled' });

    // The parent's full teardown always wins.
    const third = routed();
    broker.cancelSession('parent-1');
    await expect(third.p).resolves.toMatchObject({ behavior: 'canceled' });
    expect(broker.respond(third.id, { behavior: 'allow' })).toBe(false);
    expect(emitted.some((e) => e.type === 'PermissionExpired')).toBe(true);
  });
});

describe('an open question keeps being announced until it is answered', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('re-announces identically (same id, same payload) every interval, across sessions, then stops once answered', async () => {
    const { broker, emitted, ask } = rig();
    const a = ask({ toolName: 'Read', toolInput: { file_path: '/x' }, external: true });
    ask({ sessionId: 's2', toolName: 'Read' });
    emitted.length = 0;
    vi.advanceTimersByTime(ASK_REANNOUNCE_MS);
    expect(emitted.map((e) => e.sessionId).sort()).toEqual(['s1', 's2']);
    // Same _requestId is what lets the renderer treat a healthy repeat as a no-op instead of a second card.
    const again = emitted.find((e) => e.sessionId === 's1');
    expect(again.type).toBe('PermissionRequest');
    expect(again.payload._requestId).toBe(a.id);
    vi.advanceTimersByTime(ASK_REANNOUNCE_MS * 2);
    expect(emitted).toHaveLength(6);

    broker.respond(a.id, { behavior: 'allow' });
    await a.p;
    emitted.length = 0;
    vi.advanceTimersByTime(ASK_REANNOUNCE_MS);
    expect(emitted.map((e) => e.sessionId)).toEqual(['s2']); // only the still-open one
  });

  it('stops re-announcing after a cancel', async () => {
    const { broker, emitted, ask } = rig();
    const { p } = ask();
    broker.cancelSession('s1');
    await p;
    const settled = emitted.length;
    vi.advanceTimersByTime(ASK_REANNOUNCE_MS * 5);
    expect(emitted).toHaveLength(settled);
  });

  it('pendingEventsFor replays one session\'s open asks byte-identically, and nothing for a quiet session', () => {
    const { broker, emitted, ask } = rig();
    ask({ toolInput: { command: 'npm test' } });
    ask({ toolName: 'Write', denyListed: true });
    ask({ sessionId: 's2', toolName: 'Read' });
    const events = broker.pendingEventsFor('s1');
    expect(events).toHaveLength(2); // s2's ask must not leak in
    for (const e of events) {
      expect(e.type).toBe('PermissionRequest');
      const original = emitted.find((o) => o.payload._requestId === e.payload._requestId)!;
      expect(e.payload).toEqual(original.payload);
    }
    expect(broker.pendingEventsFor('nobody')).toEqual([]);
  });
});

describe('an administrator-password question shares the plumbing but never the answer door', () => {
  const pw = { sessionId: 's1', toolUseId: 'bash-1', command: 'apt update' };

  it('announces with no password and no tool input, and only the optional fields it was given', () => {
    const { broker, emitted } = rig();
    const id = broker.askPassword({ ...pw, via: 'install.sh', triesLeft: 2 });
    expect(emitted[0]).toMatchObject({ type: 'PasswordRequest', sessionId: 's1' });
    expect(emitted[0].payload).toEqual({ _requestId: id, toolUseId: 'bash-1', command: 'apt update', via: 'install.sh', triesLeft: 2 });
    expect(id).toMatch(/^native-/);
    broker.askPassword(pw);
    expect(emitted[1].payload).toEqual({ _requestId: emitted[1].payload._requestId, toolUseId: 'bash-1', command: 'apt update' });
    const specialist = { childId: 'child-1', agentType: 'worker', title: 'Wren the Worker', parentToolCallId: 'task-1' };
    broker.askPassword({ ...pw, sessionId: 'parent-1', specialist, raisedBy: 'child-1' });
    expect(emitted[2].payload.specialist).toEqual(specialist);
  });

  it('respond() and withdraw() never cross doors', async () => {
    const { broker, emitted, ask } = rig();
    const pwId = broker.askPassword(pw);
    expect(broker.respond(pwId, { behavior: 'allow' })).toBe(false);
    expect(broker.pendingEventsFor('s1')).toHaveLength(1);
    expect(emitted.some((e) => e.type === 'PermissionResolved')).toBe(false);

    expect(broker.withdraw('nope')).toBe(false);
    const perm = ask({ sessionId: 's9' });
    expect(broker.withdraw(perm.id)).toBe(false);
    broker.respond(perm.id, { behavior: 'allow' }); // still alive: withdraw must not have resolved it
    await expect(perm.p).resolves.toMatchObject({ behavior: 'allow' });

    expect(broker.withdraw(pwId)).toBe(true);
    const tail = emitted.filter((e) => e.type.startsWith('Password'));
    expect(tail.map((e) => e.type)).toEqual(['PasswordRequest', 'PasswordResolved']);
    expect(tail[1].payload).toEqual({ _requestId: pwId });
    expect(broker.pendingEventsFor('s1')).toEqual([]);
  });

  it('is replayed and re-announced as a password ask, and cleared with PasswordResolved only', () => {
    vi.useFakeTimers();
    try {
      const { broker, emitted, types } = rig();
      broker.askPassword(pw);
      vi.advanceTimersByTime(ASK_REANNOUNCE_MS);
      expect(emitted[1].type).toBe('PasswordRequest'); // not mislabeled PermissionRequest
      expect(emitted[1].payload).toEqual(emitted[0].payload);
      expect(broker.pendingEventsFor('s1')[0].type).toBe('PasswordRequest');
      broker.cancelSession('s1');
      expect(types().slice(2)).toEqual(['PasswordResolved']); // no PermissionExpired
      expect(broker.pendingEventsFor('s1')).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('cancelAll() clears every password ask; a routed one is cleared by its child\'s teardown', () => {
    const { broker, emitted } = rig();
    broker.askPassword(pw);
    broker.askPassword({ ...pw, sessionId: 's2', toolUseId: 'bash-2' });
    broker.cancelAll();
    expect(emitted.filter((e) => e.type === 'PasswordResolved').map((e) => e.sessionId).sort()).toEqual(['s1', 's2']);

    const routedId = broker.askPassword({ ...pw, sessionId: 'parent-1', raisedBy: 'child-1' });
    expect(broker.isWaitingOnUser('child-1')).toBe(true);
    broker.cancelSession('child-1');
    expect(emitted.at(-1)).toMatchObject({ type: 'PasswordResolved', payload: { _requestId: routedId } });
  });
});
