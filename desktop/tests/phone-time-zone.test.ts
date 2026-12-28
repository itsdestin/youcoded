// A phone's backend takes its time zone from the app, at start (TZ) and when the phone changes it (headless/time-zone.ts).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let say: (event: string, params: unknown) => void = () => {};
vi.mock('../src/main/headless/host-bridge', () => ({ onHostEvent: (l: typeof say) => { say = l; return () => {}; } }));
import { followPhoneZone } from '../src/main/headless/time-zone';
import { nextDue, wordWhen } from '../src/main/automations/schedule';

const was = process.env.TZ;
beforeAll(() => { process.env.TZ = 'America/Denver'; followPhoneZone(); });
afterAll(() => { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; });

const seven = { kind: 'schedule', every: 'day', at: '7:00' } as const;
const next = (from: string): string => new Date(nextDue(seven, Date.parse(from))).toISOString();

describe('the time zone of a phone backend', () => {
  it('reads times on the zone it was started with', () => {
    expect(next('2027-01-10T00:00:00Z')).toBe('2027-01-10T14:00:00.000Z');
    expect(wordWhen(Date.parse('2027-01-10T12:49:00Z'), Date.parse('2027-01-10T13:00:00Z'))).toBe('Today at 5:49');
  });

  it('works everything out anew when the phone moves, and over the change to summer time', () => {
    say('timezone', { zone: 'Europe/Berlin' });
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Europe/Berlin');
    expect(next('2027-01-10T00:00:00Z')).toBe('2027-01-10T06:00:00.000Z');
    expect(next('2027-03-27T12:00:00Z')).toBe('2027-03-28T05:00:00.000Z'); // the night the clocks go forward
    expect(next('2027-03-28T12:00:00Z')).toBe('2027-03-29T05:00:00.000Z');
  });

  it('keeps its zone when the message says none', () => {
    say('timezone', {});
    say('foreground', { zone: 'Asia/Tokyo' });
    expect(process.env.TZ).toBe('Europe/Berlin');
  });
});
