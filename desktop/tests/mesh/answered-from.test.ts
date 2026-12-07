// Watching deck W-12, the host's half: which device answered a permission request reaches the closing event the card reads. Only an answer that came through the Mesh's
// peer door leaves a name; a local answer leaves none. A note is said once, and a pile of never-announced notes cannot grow without bound.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noteAnswerFromDevice, takeAnswerNote } from '../../src/main/permission-answer-note';
import { permissionsChannels } from '../../src/main/ipc/permissions';
import { HookRelay } from '../../src/main/hook-relay';
import { randomUUID } from 'crypto';
import { setActiveMeshUi } from '../../src/main/mesh/active';

afterEach(() => { setActiveMeshUi(null); vi.restoreAllMocks(); });

describe('the answer note', () => {
  it('is said once, then gone', () => {
    noteAnswerFromDevice('r1', { device: 'Phone', allowed: true });
    expect(takeAnswerNote('r1')).toEqual({ answeredFrom: { device: 'Phone', allowed: true } });
    expect(takeAnswerNote('r1')).toEqual({});
  });
  it('is empty for a request nobody noted', () => { expect(takeAnswerNote('never')).toEqual({}); });
  it('never grows past a small bound', () => {
    for (let i = 0; i < 200; i++) noteAnswerFromDevice(`k${i}`, { device: 'Phone', allowed: true });
    expect(takeAnswerNote('k0')).toEqual({});
    expect(takeAnswerNote('k199')).toHaveProperty('answeredFrom');
  });
});

describe('the permission channel', () => {
  const handler = permissionsChannels.find((c) => c.name === 'permission:respond')!.handler as (p: unknown, ctx: unknown) => unknown;
  const ui = { deviceName: (hex: string) => (hex === 'aa' ? 'Phone' : null) };

  it('a call from a paired device leaves its name and verdict for the closing event', async () => {
    setActiveMeshUi(ui as never);
    const nativeHost = { respondPermission: () => true };
    await handler({ requestId: 'ask-1', decision: { decision: { behavior: 'deny' } } }, { peer: true, deviceId: 'aa', runtime: { nativeHost } });
    expect(takeAnswerNote('ask-1')).toEqual({ answeredFrom: { device: 'Phone', allowed: false } });
    await handler({ requestId: 'ask-2', decision: { decision: { behavior: 'allow' } } }, { peer: true, deviceId: 'aa', runtime: { nativeHost } });
    expect(takeAnswerNote('ask-2')).toEqual({ answeredFrom: { device: 'Phone', allowed: true } });
  });
  it('an answer from this computer\'s own window or a phone leaves nothing', async () => {
    setActiveMeshUi(ui as never);
    const nativeHost = { respondPermission: () => true };
    await handler({ requestId: 'ask-3', decision: { decision: { behavior: 'allow' } } }, { runtime: { nativeHost } });
    await handler({ requestId: 'ask-4', decision: { decision: { behavior: 'allow' } } }, { deviceId: 'aa', runtime: { nativeHost } }); // a phone has a deviceId but no `peer`
    expect(takeAnswerNote('ask-3')).toEqual({});
    expect(takeAnswerNote('ask-4')).toEqual({});
  });
  it('a device the list does not know leaves nothing (no invented name)', async () => {
    setActiveMeshUi(ui as never);
    await handler({ requestId: 'ask-5', decision: { decision: { behavior: 'allow' } } }, { peer: true, deviceId: 'zz', runtime: { nativeHost: { respondPermission: () => true } } });
    expect(takeAnswerNote('ask-5')).toEqual({});
  });
});

describe('the closing event', () => {
  it('names the device when one answered (Claude Code hook path)', async () => {
    // a private pipe name per test (as hook-relay.test.ts does), so the shared /tmp folder is never the socket's home
    const relay = new HookRelay(`\\\\.\\pipe\\claude-desktop-hooks-test-${randomUUID()}`);
    await relay.start();
    try {
      const first = new Promise<any>((r) => relay.once('hook-event', r));
      const net = await import('net');
      const client = net.createConnection((relay as any).pipeName);
      await new Promise<void>((res, rej) => { client.on('connect', res); client.on('error', rej); });
      client.write(JSON.stringify({ hook_event_name: 'PermissionRequest', _desktop_session_id: 'sess-9' }) + '\n');
      const ask = await first;
      const id = ask.payload._requestId as string;
      const closed = new Promise<any>((r) => relay.on('hook-event', (e: any) => { if (e.type === 'PermissionResolved') r(e); }));
      noteAnswerFromDevice(id, { device: 'Phone', allowed: true });
      expect(relay.respond(id, { decision: { behavior: 'allow' } })).toBe(true);
      expect((await closed).payload).toEqual({ _requestId: id, answeredFrom: { device: 'Phone', allowed: true } });
      client.destroy();
    } finally { relay.stop(); }
  });
});
