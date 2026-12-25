import { describe, it, expect } from 'vitest';
import { SessionRecords } from '../src/main/session-record';

const S = 's';
const hook = (type: string, payload: Record<string, unknown>) => ({ type, sessionId: S, payload, timestamp: 1 });
const ev = (type: string, data: Record<string, unknown>, uuid: string) => ({ type, sessionId: S, uuid, timestamp: Date.now(), data });
const request = (id: string, tool: string, input: unknown, extra = {}) => hook('PermissionRequest', { _requestId: id, tool_name: tool, tool_input: input, ...extra });
const closed = (id: string) => hook('PermissionExpired', { _requestId: id, _reason: 'hook-closed' });
const fresh = () => { const r = new SessionRecords(); r.begin(S); return r; };

describe('what the Inbox reads from the session record', () => {
  it('says which asks have a closed hook', () => {
    const r = fresh();
    r.note(S, 'hook:event', request('a', 'Bash', { command: 'ls' }));
    r.note(S, 'hook:event', request('b', 'Bash', { command: 'pwd' }));
    r.note(S, 'hook:event', closed('b'));
    expect(r.askEntries(S).map((a) => [(a.event as any).payload._requestId, a.expired])).toEqual([['a', false], ['b', true]]);
  });

  it('a kept ask goes when its own tool result arrives, and no other', () => {
    const r = fresh();
    r.note(S, 'transcript:event', ev('tool-use', { toolUseId: 't1', toolName: 'Bash', toolInput: { command: 'ls' } }, 'u1'));
    r.note(S, 'transcript:event', ev('tool-use', { toolUseId: 't2', toolName: 'Bash', toolInput: { command: 'rm x' } }, 'u2'));
    r.note(S, 'hook:event', request('a', 'Bash', { command: 'rm x' }));
    r.note(S, 'hook:event', closed('a'));
    r.note(S, 'transcript:event', ev('tool-result', { toolUseId: 't1' }, 'u3'));
    expect(r.askEntries(S)).toHaveLength(1);
    r.note(S, 'transcript:event', ev('tool-result', { toolUseId: 't2' }, 'u4'));
    expect(r.askEntries(S)).toHaveLength(0);
  });

  it('a live ask is not removed by a matching result', () => {
    const r = fresh();
    r.note(S, 'transcript:event', ev('tool-use', { toolUseId: 't1', toolName: 'Bash', toolInput: { command: 'ls' } }, 'u1'));
    r.note(S, 'hook:event', request('a', 'Bash', { command: 'ls' }));
    r.note(S, 'transcript:event', ev('tool-result', { toolUseId: 't1' }, 'u2'));
    expect(r.askEntries(S)).toHaveLength(1);
  });

  it('names the password asks and the running tool', () => {
    const r = fresh();
    r.note(S, 'hook:event', hook('PasswordRequest', { _requestId: 'pw1' }));
    r.note(S, 'transcript:event', ev('tool-use', { toolUseId: 't1', toolName: 'Read', toolInput: {} }, 'u1'));
    expect(r.passwordAsksOf(S)).toEqual(['pw1']);
    expect(r.runningToolOf(S)).toBe('Read');
  });

  it('tells a listener about every event it records, password asks included', () => {
    const r = fresh();
    const seen: string[] = [];
    const off = r.addNoteListener((_id, type, payload) => seen.push(`${type}:${(payload as any).type}`));
    r.note(S, 'hook:event', hook('PasswordRequest', { _requestId: 'pw1' }));
    r.note(S, 'hook:event', request('a', 'Bash', {}));
    off();
    r.note(S, 'hook:event', request('b', 'Bash', {}));
    expect(seen).toEqual(['hook:event:PasswordRequest', 'hook:event:PermissionRequest']);
  });
});
