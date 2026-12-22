// The remote shim's `window.claude.pages`, same shape as preload's. The shim tracks live sockets itself: when this
// browser's connection drops, the computer closes them and cannot say so, so each is reported 'closed'.
import type { PageSocketEvent, PagesBridge } from '../shared/pages-types';

type Invoke = (type: string, payload?: any, opts?: { timeoutMs?: number }) => Promise<any>;
/** Long, or a save still uploading "times out" and is sent again. A dropped connection still fails at once. */
const SAVE_TIMEOUT = { timeoutMs: 10 * 60_000 };
type Listen = (channel: string, cb: (...args: any[]) => void) => (...args: any[]) => void;
type Unlisten = (channel: string, cb: (...args: any[]) => void) => void;

export function createRemotePagesBridge(invoke: Invoke, addListener: Listen, removeListener: Unlisten) {
  const live = new Set<string>();
  const socketSubs = new Set<(e: PageSocketEvent) => void>();
  const tell = (e: PageSocketEvent) => { for (const cb of [...socketSubs]) { try { cb(e); } catch { /* one listener's error is not another's */ } } };

  const bridge: PagesBridge = {
    list: () => invoke('pages:list'),
    get: (id: string) => invoke('pages:get', { id }),
    setPinned: (id: string, pinned: boolean) => invoke('pages:set-pinned', { id, pinned }),
    setData: (id: string, data: unknown, edit?: unknown) => invoke('pages:set-data', { id, data, edit }, SAVE_TIMEOUT),
    onChanged: (cb: (pages: any[]) => void) => {
      const handler = addListener('pages:changed', (pages: any) => cb(pages));
      return () => removeListener('pages:changed', handler);
    },
    // A remote approval may only REUSE a saved key; the host refuses pasted key material.
    approve: (id: string, keys: Record<string, string>, addresses?: Record<string, string>) => invoke('pages:approve', { id, keys, addresses }),
    removeConnection: (id: string, connectionId: string) => invoke('pages:remove-connection', { id, connectionId }),
    refresh: (id: string) => invoke('pages:refresh', { id }),
    savedKeys: () => invoke('pages:saved-keys'),
    deleteSavedKey: (service: string, address: string) => invoke('pages:delete-saved-key', { service, address }),
    // Runs on the desktop with its credential; only the redacted answer crosses.
    fetch: (id: string, request: any) => invoke('pages:fetch', { id, request }),
    // Desktop only: a bank sign-in opens a browser.
    plaid: (id: string, request: any) => invoke('pages:plaid', { id, request }),
    // Desktop only: a program runs with full access.
    runProgram: (id: string, file: string, input: string) => invoke('pages:run-program', { id, file, input }),
    stopPrograms: (id: string) => invoke('pages:stop-programs', { id }),
    socketOpen: async (req) => {
      const r = await invoke('pages:socket-open', req);
      if (r?.ok) live.add(r.socket);
      return r;
    },
    socketSend: (req) => invoke('pages:socket-send', req),
    socketClose: (req) => { live.delete(req.socket); return invoke('pages:socket-close', req); },
    socketPing: (req) => invoke('pages:socket-ping', req),
    // Camera video events arrive on the socket-event push.
    videoStart: async (req) => {
      const r = await invoke('pages:video-start', req);
      if (r?.ok) live.add(r.video);
      return r;
    },
    videoStop: (req) => { live.delete(req.video); return invoke('pages:video-stop', req); },
    videoPing: (req) => invoke('pages:video-ping', req),
    onSocketEvent: (cb) => { socketSubs.add(cb); return () => { socketSubs.delete(cb); }; },
  };

  return {
    bridge,
    push(event: PageSocketEvent): void {
      if ((event?.kind === 'state' && event.state === 'closed') || event?.kind === 'video-stopped') live.delete(event.socket);
      tell(event);
    },
    connectionLost(): void {
      for (const socket of [...live]) tell(socket.startsWith('lv_') ? { socket, kind: 'video-stopped', why: 'Lost the connection to your computer.' } : { socket, kind: 'state', state: 'closed', why: 'Lost the connection to your computer.' });
      live.clear();
    },
  };
}
