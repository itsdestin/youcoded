// @vitest-environment node
// Every push the shim hands on untouched reaches the subscriber the renderer uses for it.
// first-run:state is left out: it only subscribes inside the Android app's own page.
import { describe, it, expect, vi, afterAll } from 'vitest';

class FakeWebSocket {
  static last: FakeWebSocket;
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWebSocket.last = this; }
  send() {}
  close() {}
  open() { this.readyState = 1; this.onopen?.(); }
  receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

const SUBSCRIBERS: Array<[string, string]> = [
  ['hook:replay-complete', 'on.hookReplayComplete'], ['session:created', 'on.sessionCreated'],
  ['session:moved', 'on.sessionMoved'], ['status:data', 'on.statusData'],
  ['transcript:event', 'on.transcriptEvent'], ['transcript:shrink', 'on.transcriptShrink'],
  ['syncspaces:event', 'syncSpaces.onEvent'], ['github:connect-done', 'github.onConnectDone'],
  ['appearance:sync', 'appearance.onSync'], ['engine:install-progress', 'engine.onInstallProgress'],
  ['engine:status-changed', 'engine.onStatusChanged'], ['models:download-progress', 'models.onDownloadProgress'],
  ['native:model-state', 'native.onModelState'], ['native:permission-mode', 'native.onPermissionMode'],
  ['native:shell-event', 'on.shellEvent'], ['native:session-context', 'native.onSessionContext'],
  ['system:back', 'system.onBack'], ['pages:changed', 'pages.onChanged'],
  ['artifacts:changed', 'artifacts.onChanged'], ['git:changed', 'git.onChanged'],
  ['docComments:changed', 'docComments.onChanged'], ['specialists:event', 'on.specialistEvent'],
  ['agy:side-update', 'on.agySideUpdate'], ['social:presence-event', 'social.onPresenceEvent'],
];

describe('remote-shim: plain pushes', () => {
  afterAll(() => { vi.unstubAllGlobals(); });

  it('reach their subscribers', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', search: '' });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    const shim = await import('../src/renderer/remote-shim');
    shim.installShim();
    const connected = shim.connect('pw', false);
    const ws = FakeWebSocket.last;
    ws.open();
    ws.receive({ type: 'auth:ok', deviceId: 'd', secret: 's', platform: 'desktop' });
    await connected;

    const silent: string[] = [];
    for (const [type, member] of SUBSCRIBERS) {
      const [ns, name] = member.split('.');
      const cb = vi.fn();
      (window as any).claude[ns][name](cb);
      ws.receive({ type, payload: { marker: type, path: 'p', paths: [] } });
      if (cb.mock.calls.length === 0) silent.push(type);
    }
    expect(silent).toEqual([]);
  });
});
