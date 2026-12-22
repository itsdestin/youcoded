// Which permission mode a chat starts in after it moves to another device: the sealed mode, the caps, the offline case, and how it is applied to the start (carried-mode.ts, carried-start.ts).
import { describe, expect, it } from 'vitest';
import { chooseStartMode, pickCarried } from '../../src/main/mesh/carried-mode';
import { applyCarriedMode, type CarriedStartDeps } from '../../src/main/carried-start';
import { claudeStartMode } from '../../src/main/claude-start-mode';
import { readSettingValue } from '../../src/main/mesh/control/settings';

describe('picking the value to carry', () => {
  const LA = '0123456789abcdef0123'; const LB = 'fedcba9876543210ffff';
  it('uses the sealed mode only for the very seal that was taken over (same lease and same head)', () => {
    const s = { sealedMode: '0123456789abcdef:120:plan', permissionMode: 'auto' };
    expect(pickCarried(s, { lease: LA, lines: 120 })).toEqual({ mode: 'plan', sealed: true });
    // another head, or another lease at the same head, never applies; the latest recorded mode is used instead, as an unsealed one
    expect(pickCarried(s, { lease: LA, lines: 90 })).toEqual({ mode: 'auto', sealed: false });
    expect(pickCarried(s, { lease: LB, lines: 120 })).toEqual({ mode: 'auto', sealed: false });
    expect(pickCarried(s, null)).toEqual({ mode: 'auto', sealed: false });
  });
  it('a seal that says "none" carries no mode at all, so an older seal at the same head cannot be read (A to B to C)', () => {
    // A sealed N in bypass; B took the chat without knowing its mode and sealed the same head N with `none`
    expect(pickCarried({ sealedMode: 'fedcba9876543210:50:none' }, { lease: LB, lines: 50 })).toEqual({ mode: 'none', sealed: true });   // not a mode: the start stays the device's own
    // had B written nothing, A's value would be there, but its lease is not B's: it is refused too
    expect(pickCarried({ sealedMode: '0123456789abcdef:50:bypass' }, { lease: LB, lines: 50 })).toBeNull();
  });
  it('is nothing when nothing was recorded', () => { expect(pickCarried({}, { lease: LA, lines: 5 })).toBeNull(); expect(pickCarried({ sealedMode: '0123456789abcdef:5:plan' }, { lease: LA, lines: 6 })).toBeNull(); });
});

describe('a carried mode is carried exactly (Claude Code chats)', () => {
  const base = { kind: 'claude' as const };
  it('every mode, bypass included, is carried as it was, sealed or not', () => {
    for (const mode of ['plan', 'normal', 'auto-accept', 'auto', 'bypass']) for (const sealed of [true, false]) expect(chooseStartMode({ ...base, carried: { mode, sealed } })).toEqual({ mode, why: 'carried' });
  });
  it('a mode from the other kind of chat, or no mode, changes nothing', () => {
    expect(chooseStartMode({ ...base, carried: { mode: 'full-auto', sealed: true } })).toEqual({ mode: null, why: 'unknown-mode' });
    expect(chooseStartMode({ ...base, carried: null })).toEqual({ mode: null, why: 'none' });
  });
});

describe('a carried mode is carried exactly (assistant chats)', () => {
  const base = { kind: 'native' as const };
  it('Full auto, like every other mode, is carried as it was, sealed or not', () => {
    for (const mode of ['ask', 'auto-edit', 'full-auto']) for (const sealed of [true, false]) expect(chooseStartMode({ ...base, carried: { mode, sealed } })).toEqual({ mode, why: 'carried' });
  });
  it('a Claude Code mode is not an assistant mode', () => { expect(chooseStartMode({ ...base, carried: { mode: 'bypass', sealed: true } })).toEqual({ mode: null, why: 'unknown-mode' }); });
});

describe('applying it to the start', () => {
  const deps = (o: Partial<CarriedStartDeps> & { stored?: Array<[string, string | null]> } = {}): CarriedStartDeps => ({
    setNativeMode: async (id, m) => { o.stored?.push([id, m]); }, log: () => undefined, ...o,
  });
  const claude: { provider: string; resumeSessionId: string; cwd: string; skipPermissions: boolean; startMode?: string } = { provider: 'claude', resumeSessionId: 'c1', cwd: '/p', skipPermissions: false };
  it('names the carried mode to Claude Code, and the badge shows it from the first moment', async () => {
    const out = await applyCarriedMode(claude, { mode: 'plan', sealed: true }, deps());
    expect(out.startMode).toBe('plan');
    expect(claudeStartMode(false, 'acceptEdits', out.startMode)).toEqual({ args: ['--permission-mode', 'plan'], badge: 'plan' });   // outranks the person's own default for all chats
  });
  it('bypass uses the very Skip permissions switch a new Skip-permissions chat starts with, whatever this device allowed before', async () => {
    const out = await applyCarriedMode(claude, { mode: 'bypass', sealed: true }, deps());
    expect(out.skipPermissions).toBe(true); expect(out.startMode).toBeUndefined();
    expect(claudeStartMode(out.skipPermissions, undefined, out.startMode)).toEqual({ args: ['--dangerously-skip-permissions'], badge: 'bypass' });
  });
  it('leaves a start alone when the person set Skip permissions for this resume, or it is a terminal', async () => {
    const same = { ...claude, skipPermissions: true, skipPermissionsChosen: true };
    expect(await applyCarriedMode(same, { mode: 'plan', sealed: true }, deps())).toBe(same);
    const shell = { provider: 'shell' };
    expect(await applyCarriedMode(shell, { mode: 'plan', sealed: true }, deps())).toBe(shell);
  });
  it('an assistant chat gets the carried mode saved for its resume, and an older mode this device held is forgotten when nothing is carried', async () => {
    const stored: Array<[string, string | null]> = [];
    const native = { provider: 'native', resumeSessionId: 'n1', cwd: '/p' };
    await applyCarriedMode(native, { mode: 'ask', sealed: true }, deps({ stored }));
    await applyCarriedMode(native, { mode: 'full-auto', sealed: false }, deps({ stored }));   // carried exactly
    await applyCarriedMode(native, null, deps({ stored }));
    expect(stored).toEqual([['n1', 'ask'], ['n1', 'full-auto'], ['n1', null]]);
  });
});

describe('the settings that carry it are read strictly', () => {
  it('refuses anything but a known level or mode', () => {
    expect(readSettingValue('effort', 'high')).toBe('high');
    expect(() => readSettingValue('effort', 'extreme')).toThrow();
    expect(() => readSettingValue('effort', true)).toThrow();
    expect(readSettingValue('fast', true)).toBe(true);
    expect(() => readSettingValue('fast', 'on')).toThrow();
    expect(readSettingValue('permissionMode', 'plan')).toBe('plan');
    expect(() => readSettingValue('permissionMode', 'god')).toThrow();
    expect(readSettingValue('sealedMode', '0123456789abcdef:12:bypass')).toBe('0123456789abcdef:12:bypass');
    expect(readSettingValue('sealedMode', '0123456789abcdef:12:none')).toBe('0123456789abcdef:12:none');
    for (const bad of ['bypass', '12:bypass', '0123456789abcdef:12:god', ':plan', '0123456789abcdef:12:plan:x', 'zz:plan']) expect(() => readSettingValue('sealedMode', bad)).toThrow();
  });
});
