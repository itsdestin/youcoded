// A person's app preferences kept in step on every device (`rec:pref:<name>:<item>`), and which device made the set.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fieldFits, scopeOfKey } from '../../src/main/mesh/control/settings';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('preference records', () => {
  it('have their own kind of key', () => {
    expect(scopeOfKey('rec:pref:theme:active')).toBe('pref');
    expect(scopeOfKey('rec:pref:')).toBeNull();
    expect(fieldFits('pref', 'rec:pref:a:b')).toBe(true);
    expect(fieldFits('pref', 'claude-code:x')).toBe(false);
    expect(fieldFits('note', 'rec:pref:a:b')).toBe(false);
  });
  it('a long value reaches the other device, an old time loses to a real one, and only the maker of the set is first', async () => {
    W = serviceWorld(['A', 'B'], { real: true });
    const A = await W.boot('A'); const B = await W.boot('B');
    expect(A.svc.isFirstDeviceOfSet()).toBe(false);
    await A.svc.createSet(); await W.pair('A', 'B');
    expect([A.svc.isFirstDeviceOfSet(), B.svc.isFirstDeviceOfSet()]).toEqual([true, false]);
    const long = JSON.stringify({ t: 'é'.repeat(31_000) });
    await A.svc.setSetting('rec:pref:theme:custom', 'pref', long, 1, true);
    await vi.waitFor(async () => expect((await B.svc.settingsOf('rec:pref:theme:custom')).pref).toBe(long), { timeout: 30_000 });
    expect((await B.svc.settingTimesOf('rec:pref:theme:custom')).pref).toBe(1);
    await B.svc.setSetting('rec:pref:theme:custom', 'pref', '');
    await vi.waitFor(async () => expect((await A.svc.settingsOf('rec:pref:theme:custom')).pref).toBe(''), { timeout: 30_000 });
  }, 90_000);
});
