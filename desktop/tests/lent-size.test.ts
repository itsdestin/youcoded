// A Remote access visitor's terminal size is lent: it goes back to the computer window's own once the visitor stops looking.
// The real RemoteServer with fake sockets; the page sends only what a released one already sends.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { SessionRecords } from '../src/main/session-record';
import { AudienceFills } from '../src/main/audience-fill';
import { WindowRegistry } from '../src/main/window-registry';
import { bindSessionOps } from '../src/main/ipc/session';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); bindSessionOps(null); });

async function host() {
  const { RemoteServer } = await import('../src/main/remote-server');
  const calls: string[] = [];
  const sessions = Object.assign(new EventEmitter(), {
    getAllSessions: () => [],
    resizeSession: (_id: string, cols: number, rows: number, visit?: boolean) => { calls.push(`${visit ? 'visit' : 'window'} ${cols}x${rows}`); return true; },
    endVisit: () => { calls.push('back'); },
  });
  const server: any = new RemoteServer(sessions as never, new EventEmitter() as never, { enabled: true, port: 9900, toSafeObject: () => ({}) } as never, undefined,
    { audience: new WindowRegistry(), getNativeRuntime: () => ({ records: new SessionRecords(), fills: new AudienceFills() }) as never });
  server.hasOwnWindow = () => true;
  bindSessionOps({ sessionManager: { getSession: () => undefined } } as never);
  /** `alive` false = the phone vanished: it answers no more checks. */
  const visit = (device: string) => {
    const phone = { alive: true };
    const ws: any = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn(), terminate: vi.fn(),
      ping: () => { if (phone.alive) ws.emit('pong'); },
    });
    server.addClient(ws, device, '127.0.0.1');
    const say = (type: string, payload: unknown) => { ws.emit('message', JSON.stringify({ type, id: type === 'session:resize' ? undefined : 'r1', payload })); };
    return Object.assign(phone, { size: (cols: number) => say('session:resize', { sessionId: 's', cols, rows: 30 }), say, leave: () => ws.emit('close', 1001, Buffer.from('')) });
  };
  const wait = (s: number) => vi.advanceTimersByTimeAsync(s * 1000);
  return { server, sessions, calls, visit, wait };
}

describe('a Remote access visitor’s terminal size', () => {
  it('goes back 15 s after the last visitor leaves, not while another one is still looking', async () => {
    const h = await host();
    const a = h.visit('a'); const b = h.visit('b');
    a.size(50); b.size(60);
    b.leave(); await h.wait(20);
    expect(h.calls).toEqual(['visit 50x30', 'visit 60x30']);
    a.leave(); await h.wait(14);
    expect(h.calls).not.toContain('back');
    await h.wait(2);
    expect(h.calls.filter((c) => c === 'back')).toHaveLength(1);
  });

  it('a page that drops and returns within the wait costs nothing; one that returns later gets its size again', async () => {
    const h = await host();
    const a = h.visit('a'); a.size(50); a.leave();
    await h.wait(5);
    h.visit('a').say('session:open', { sessionId: 's', ptyOnly: true });
    await h.wait(30);
    expect(h.calls).toEqual(['visit 50x30']);
    const c = h.visit('c'); c.size(40); c.say('session:unwatch', { sessionId: 's' });
    const again = h.visit('a'); again.leave(); // the second connection of `a` replaced the first: it holds no claim of its own
    await h.wait(30);
    expect(h.calls.at(-1)).toBe('back');
    h.visit('a').say('session:open', { sessionId: 's', ptyOnly: true });
    expect(h.calls.at(-1)).toBe('visit 50x30');
  });

  it('a vanished phone: given back within 45 s, and lent again if it answers after all', async () => {
    const h = await host();
    const a = h.visit('a'); a.size(50);
    await h.wait(120);
    expect(h.calls).toEqual(['visit 50x30']);   // answering checks = still looking
    a.alive = false;
    await h.wait(45);
    expect(h.calls).toEqual(['visit 50x30', 'back']);
    a.say('remote:ping', {});
    expect(h.calls.at(-1)).toBe('visit 50x30');
  });

  it('nothing is given back once the computer’s window has set a size, or with no window open', async () => {
    const h = await host();
    const a = h.visit('a'); a.size(50);
    h.sessions.emit('own-resize', 's');
    a.leave(); await h.wait(20);
    h.server.hasOwnWindow = () => false;
    const b = h.visit('b'); b.size(60); b.leave(); await h.wait(20);
    expect(h.calls).toEqual(['visit 50x30', 'visit 60x30']);
  });
});
