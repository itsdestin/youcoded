// A mode step asked for by a WATCHING device: the computer running the chat must end up saying the same mode as Claude Code and as the
// watcher's chip. Claude Code draws no footer for its plain mode, so stepping from auto into plain used to leave the computer on AUTO.
import { describe, it, expect } from 'vitest';
import { SessionRecords } from '../src/main/session-record';
import { createPublish } from '../src/main/publish';
import { SessionLiveFacts } from '../src/main/session-live';
import { nextPermissionMode } from '../src/shared/permission-mode-cycle';

const S = 'sess-1';
function host(start: string | null) {
  const records = new SessionRecords({});
  records.begin(S);
  const sent: Array<{ type: string; payload: any }> = [];
  const publish = createPublish({ records, toWindows: (_s, ch, args) => { sent.push({ type: ch, payload: args[0] }); }, toSockets: () => {} });
  const wrote: string[] = [];
  const live = new SessionLiveFacts({ publish, records, isClaude: () => true, currentMode: () => start ?? undefined, onModeRead: (_id, m) => { wrote.push(m); } });
  if (start) publish(S, 'session:permission-mode', { sessionId: S, mode: start });
  sent.length = 0;
  return { live, sent, records, wrote };
}

describe('the mode cycle', () => {
  it('goes normal, accept edits, plan, then auto only where auto is available, then bypass only with Skip permissions', () => {
    expect(nextPermissionMode('normal', { canAuto: false, canBypass: false })).toBe('auto-accept');
    expect(nextPermissionMode('plan', { canAuto: false, canBypass: false })).toBe('normal');
    expect(nextPermissionMode('plan', { canAuto: true, canBypass: false })).toBe('auto');
    expect(nextPermissionMode('auto', { canAuto: true, canBypass: false })).toBe('normal');
    expect(nextPermissionMode('auto', { canAuto: true, canBypass: true })).toBe('bypass');
    expect(nextPermissionMode('unknown', { canAuto: true, canBypass: true })).toBe('normal'); // an unknown start begins the cycle fresh
  });
});

describe('a mode step typed on behalf of a watching device', () => {
  it('from auto into plain mode: the computer now says normal, once, and its record agrees', () => {
    const h = host('auto');
    h.live.noteModeStepped(S, { canAuto: false, canBypass: false });
    expect(h.sent.filter((m) => m.type === 'session:permission-mode').map((m) => m.payload.mode)).toEqual(['normal']);
    expect(h.records.facts(S)!.permissionMode).toBe('normal');
    expect(h.wrote).toEqual(['normal']);
  });

  it('into a mode that draws a footer it says nothing itself (the footer reader will)', () => {
    const h = host('normal');
    h.live.noteModeStepped(S, { canAuto: false, canBypass: false });
    expect(h.sent).toEqual([]);
  });

  it('a session already in normal that is stepped again is not announced as normal twice', () => {
    const h = host('plan');
    h.live.noteModeStepped(S, { canAuto: false, canBypass: false });
    h.live.noteModeStepped(S, { canAuto: false, canBypass: false });
    expect(h.sent.filter((m) => m.type === 'session:permission-mode')).toHaveLength(1);
  });
});
