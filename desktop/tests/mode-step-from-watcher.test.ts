// A mode step asked for by a WATCHING device: the computer running the chat must end up saying the same mode as Claude Code and as the
// watcher's chip. Claude Code draws no footer for its plain mode, so stepping from auto into plain used to leave the computer on AUTO.
import { describe, it, expect, vi } from 'vitest';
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

const modes = (h: ReturnType<typeof host>) => h.sent.filter((m) => m.type === 'session:permission-mode').map((m) => m.payload.mode);
const plain = () => ({ covered: false, screen: '  ? for shortcuts\n' });
const footer = (words: string) => () => ({ covered: false, screen: `  ⏵⏵ ${words} (shift+tab to cycle)\n` });

describe('a mode step typed on behalf of a watching device: the computer reads what Claude Code actually shows', () => {
  it('waits for the terminal to settle, then says normal when no mode footer is drawn (from auto into plain mode)', () => {
    vi.useFakeTimers();
    try {
      const h = host('auto');
      h.live.noteModeStepped(S, plain);
      expect(modes(h)).toEqual([]);   // nothing is guessed before the screen has been read
      vi.advanceTimersByTime(1000);
      expect(modes(h)).toEqual(['normal']);
      expect(h.records.facts(S)!.permissionMode).toBe('normal');
      expect(h.wrote).toEqual(['normal']);
    } finally { vi.useRealTimers(); }
  });

  it('two quick steps (plan, auto, then plain) end on what the screen shows, read once after the last step', () => {
    vi.useFakeTimers();
    try {
      const h = host('plan');
      const reads: number[] = [];
      h.live.noteModeStepped(S, () => { reads.push(1); return footer('auto mode on')(); });
      vi.advanceTimersByTime(100);
      h.live.noteModeStepped(S, () => { reads.push(2); return plain(); });
      vi.advanceTimersByTime(1000);
      expect(reads).toEqual([2]);
      expect(modes(h)).toEqual(['normal']);
    } finally { vi.useRealTimers(); }
  });

  it('a session whose mode this computer did not know says the mode the footer draws, not "normal"', () => {
    vi.useFakeTimers();
    try {
      const h = host(null);
      h.live.noteModeStepped(S, footer('accept edits on'));
      vi.advanceTimersByTime(1000);
      expect(modes(h)).toEqual(['auto-accept']);
    } finally { vi.useRealTimers(); }
  });

  it('a key swallowed by an open dialog changes nothing: no mode is published while something covers the footer', () => {
    vi.useFakeTimers();
    try {
      const h = host('auto');
      h.live.noteModeStepped(S, () => ({ covered: true, screen: null }));
      h.live.noteModeStepped(S, () => ({ covered: false, screen: null }));   // an unreadable screen is no answer either
      vi.advanceTimersByTime(1000);
      expect(modes(h)).toEqual([]);
      expect(h.wrote).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('a mode that is already recorded is not announced twice', () => {
    vi.useFakeTimers();
    try {
      const h = host('plan');
      h.live.noteModeStepped(S, footer('plan mode on'));
      vi.advanceTimersByTime(1000);
      expect(modes(h)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('a session that ends before the screen is read publishes nothing', () => {
    vi.useFakeTimers();
    try {
      const h = host('auto');
      h.live.noteModeStepped(S, plain);
      h.live.forget(S);
      vi.advanceTimersByTime(1000);
      expect(modes(h)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
