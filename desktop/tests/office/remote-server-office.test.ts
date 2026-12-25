// How long a paired phone's Office window lasts (remote-server.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteServer } from '../../src/main/remote-server';
import { phoneWindows } from '../../src/main/office/office-phone-door';

const TEN_MINUTES = 10 * 60_000;

describe('a phone’s Office window', () => {
  let server: any;
  let ended: ReturnType<typeof vi.fn>;
  const socket = () => ({ readyState: 1, on: vi.fn(), send: vi.fn(), close: vi.fn(), ping: vi.fn() });
  const connect = (page: string, device = 'phone') => { server.addClient(socket(), device, '100.64.0.9', { page }); return [...server.clients].find((c: any) => c.deviceId === device); };
  const openOffice = (client: any) => { const sender = server.officeSender(client); sender.once('destroyed', ended); return sender; };

  beforeEach(() => {
    vi.useFakeTimers();
    ended = vi.fn();
    server = new RemoteServer({ on: vi.fn(), off: vi.fn(), listSessions: () => [] } as any, { on: vi.fn(), off: vi.fn() } as any, { port: 9900, enabled: true } as any);
    server.devices = { touch: vi.fn(), touchAll: vi.fn(), revoke: () => true, dismissExpired: () => false, list: () => [], expireStale: vi.fn(), revokeAll: vi.fn() };
  });
  afterEach(() => { server.invalidateTokens(); vi.useRealTimers(); });

  it('outlives a dropped connection for ten minutes, and a reconnect ends the wait', () => {
    const sender = openOffice(connect('p1'));
    server.removeClient([...server.clients][0]);
    vi.advanceTimersByTime(TEN_MINUTES - 1);
    const back = connect('p1');
    vi.advanceTimersByTime(TEN_MINUTES / 2);
    expect(ended).not.toHaveBeenCalled();
    expect(server.officeSender(back)).toBe(sender);
    server.removeClient(back);
    vi.advanceTimersByTime(TEN_MINUTES);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(sender.isDestroyed()).toBe(true);
    expect(phoneWindows.size).toBe(0);
  });

  it('looks for changes it could not be told about, each time it comes back', async () => {
    const back = vi.fn();
    openOffice(connect('p1')).on('back', back);
    server.removeClient([...server.clients][0]);
    connect('p1');
    await vi.advanceTimersByTimeAsync(0);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('ends when the phone’s page reloads, which loses its editors without closing them', () => {
    openOffice(connect('p1'));
    connect('p2');
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('still ends when a request was answered after its connection had gone', () => {
    const client = connect('p1');
    server.removeClient(client);
    openOffice(client);
    vi.advanceTimersByTime(TEN_MINUTES);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('gives its files up to whoever asks once the phone is out of reach, never while it is connected', () => {
    const client = connect('p1');
    const sender = openOffice(client);
    expect(sender.endIfAway()).toBe(false);
    server.removeClient(client);
    expect(sender.endIfAway()).toBe(true);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('ends at once for a device that is unpaired, and for no other', () => {
    openOffice(connect('p1'));
    const other = server.officeSender(connect('q1', 'tablet'));
    server.unpairDevice('phone');
    expect(ended).toHaveBeenCalledTimes(1);
    expect(other.isDestroyed()).toBe(false);
  });

  it('ends for every device when the password changes', () => {
    openOffice(connect('p1')); openOffice(connect('q1', 'tablet'));
    server.invalidateTokens();
    expect(ended).toHaveBeenCalledTimes(2);
  });
});
