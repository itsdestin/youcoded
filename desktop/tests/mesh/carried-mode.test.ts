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
    expect(pickCarried({ sealedMode: 'fedcba9876543210:50:none' }, { lease: LB, lines: 50 })).toBeNull();
    // had B written nothing, A's value would be there, but its lease is not B's: it is refused too
    expect(pickCarried({ sealedMode: '0123456789abcdef:50:bypass' }, { lease: LB, lines: 50 })).toBeNull();
  });
  it('is nothing when nothing was recorded', () => { expect(pickCarried({}, { lease: LA, lines: 5 })).toBeNull(); expect(pickCarried({ sealedMode: '0123456789abcdef:5:plan' }, { lease: LA, lines: 6 })).toBeNull(); });
});

describe('the caps on a carried mode (Claude Code chats)', () => {
  const base = { kind: 'claude' as const, bypassAllowed: false, deviceDefault: 'auto' };
  it('a sealed mode is carried as it was', () => {
    for (const mode of ['plan', 'normal', 'auto-accept', 'auto']) expect(chooseStartMode({ ...base, carried: { mode, sealed: true } })).toEqual({ mode, why: 'carried' });
  });
  it('bypass is never switched on by a chat arriving on a device that never turned Skip permissions on', () => {
    expect(chooseStartMode({ ...base, carried: { mode: 'bypass', sealed: true } })).toEqual({ mode: null, why: 'needs-opt-in' });
    expect(chooseStartMode({ ...base, carried: { mode: 'bypass', sealed: false } })).toEqual({ mode: null, why: 'needs-opt-in' });
  });
  it('bypass is carried when the new device has turned Skip permissions on', () => {
    expect(chooseStartMode({ ...base, bypassAllowed: true, carried: { mode: 'bypass', sealed: true } })).toEqual({ mode: 'bypass', why: 'carried' });
  });
  it('with nothing sealed (the old device was off) a mode is used only when it is no looser than this device\'s own default', () => {
    expect(chooseStartMode({ ...base, carried: { mode: 'plan', sealed: false } }).mode).toBe('plan');
    expect(chooseStartMode({ ...base, carried: { mode: 'normal', sealed: false } }).mode).toBe('normal');
    expect(chooseStartMode({ ...base, carried: { mode: 'auto', sealed: false } }).mode).toBe('auto');      // equal to the default
    expect(chooseStartMode({ ...base, deviceDefault: 'normal', carried: { mode: 'auto', sealed: false } })).toEqual({ mode: null, why: 'looser-than-default' });
    expect(chooseStartMode({ ...base, deviceDefault: 'normal', carried: { mode: 'auto-accept', sealed: false } })).toEqual({ mode: null, why: 'looser-than-default' });
  });
  it('a mode from the other kind of chat, or no mode, changes nothing', () => {
    expect(chooseStartMode({ ...base, carried: { mode: 'full-auto', sealed: true } })).toEqual({ mode: null, why: 'unknown-mode' });
    expect(chooseStartMode({ ...base, carried: null })).toEqual({ mode: null, why: 'none' });
  });
});

describe('the caps on a carried mode (assistant chats)', () => {
  const base = { kind: 'native' as const, bypassAllowed: false, deviceDefault: null };
  it('Full auto is never switched on by a chat arriving on a device where the person never chose it, and is carried where they did', () => {
    expect(chooseStartMode({ ...base, carried: { mode: 'full-auto', sealed: true } })).toEqual({ mode: null, why: 'needs-opt-in' });
    expect(chooseStartMode({ ...base, fullAutoAllowed: true, carried: { mode: 'full-auto', sealed: true } }).mode).toBe('full-auto');
    expect(chooseStartMode({ ...base, carried: { mode: 'auto-edit', sealed: true } }).mode).toBe('auto-edit');
  });
  it('a sealed mode is carried; an unsealed one only when it is the strictest (which is never looser than any default)', () => {
    expect(chooseStartMode({ ...base, carried: { mode: 'auto-edit', sealed: false } })).toEqual({ mode: null, why: 'looser-than-default' });
    expect(chooseStartMode({ ...base, carried: { mode: 'ask', sealed: false } }).mode).toBe('ask');
  });
});

describe('applying it to the start', () => {
  const deps = (o: Partial<CarriedStartDeps> & { stored?: Array<[string, string | null]> } = {}): CarriedStartDeps => ({
    bypassAllowed: async () => false, fullAutoAllowed: () => false, claudeDefault: () => 'auto', setNativeMode: async (id, m) => { o.stored?.push([id, m]); }, log: () => undefined, ...o,
  });
  const claude: { provider: string; resumeSessionId: string; cwd: string; skipPermissions: boolean; startMode?: string } = { provider: 'claude', resumeSessionId: 'c1', cwd: '/p', skipPermissions: false };
  it('names the carried mode to Claude Code, and the badge shows it from the first moment', async () => {
    const out = await applyCarriedMode(claude, { mode: 'plan', sealed: true }, deps());
    expect(out.startMode).toBe('plan');
    expect(claudeStartMode(false, 'acceptEdits', out.startMode)).toEqual({ args: ['--permission-mode', 'plan'], badge: 'plan' });   // outranks the person's own default for all chats
  });
  it('bypass uses the Skip permissions switch, and only when this device allows it', async () => {
    expect((await applyCarriedMode(claude, { mode: 'bypass', sealed: true }, deps({ bypassAllowed: async () => true }))).skipPermissions).toBe(true);
    const refused = await applyCarriedMode(claude, { mode: 'bypass', sealed: true }, deps());
    expect(refused.skipPermissions).toBe(false); expect(refused.startMode).toBeUndefined();   // the device's own way: its default mode, no notice
  });
  it('leaves a start alone when the person already asked for Skip permissions, or it is a terminal', async () => {
    const same = { ...claude, skipPermissions: true };
    expect(await applyCarriedMode(same, { mode: 'plan', sealed: true }, deps())).toBe(same);
    const shell = { provider: 'shell' };
    expect(await applyCarriedMode(shell, { mode: 'plan', sealed: true }, deps())).toBe(shell);
  });
  it('an assistant chat gets the carried mode saved for its resume, and an older looser one this device held is forgotten', async () => {
    const stored: Array<[string, string | null]> = [];
    const native = { provider: 'native', resumeSessionId: 'n1', cwd: '/p' };
    await applyCarriedMode(native, { mode: 'ask', sealed: true }, deps({ stored }));
    await applyCarriedMode(native, { mode: 'full-auto', sealed: false }, deps({ stored }));   // unsealed and looser: forgotten, so the preset's default applies
    await applyCarriedMode(native, null, deps({ stored }));
    expect(stored).toEqual([['n1', 'ask'], ['n1', null], ['n1', null]]);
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
