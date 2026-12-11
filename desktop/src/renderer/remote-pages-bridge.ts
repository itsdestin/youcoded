// The remote shim's `window.claude.pages`: the same shape as preload's, over
// the shim's WebSocket. Moved out of remote-shim.ts (at its line budget) when
// the live socket arrived.
//
// WHY the shim tracks live sockets itself: a socket lives on the computer, and
// when THIS browser's connection to the computer drops, the computer closes
// every socket this client owned (its drop() handler) and cannot tell us. So the
// shim tells the page side the truth — each live socket reports 'closed'.
import type { PageSocketEvent, PagesBridge } from '../shared/pages-types';

type Invoke = (type: string, payload?: any) => Promise<any>;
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
    setData: (id: string, data: unknown) => invoke('pages:set-data', { id, data }),
    onChanged: (cb: (pages: any[]) => void) => {
      const handler = addListener('pages:changed', (pages: any) => cb(pages));
      return () => removeListener('pages:changed', handler);
    },
    // Phase 2. Approving from here may only REUSE a key already saved on the
    // desktop; the host refuses pasted key material from a remote caller, so
    // the rule holds even if this file is bypassed entirely.
    approve: (id: string, keys: Record<string, string>, addresses?: Record<string, string>, folders?: Record<string, string>, acknowledgedPrograms?: string[]) => invoke('pages:approve', { id, keys, addresses, folders, acknowledgedPrograms }),
    removeConnection: (id: string, connectionId: string) => invoke('pages:remove-connection', { id, connectionId }),
    openWebsite: (id: string, url: string, remember: boolean, open: boolean) => invoke('pages:open-website', { id, url, remember, open }),
    forgetOpenSite: (id: string, site: string) => invoke('pages:forget-open-site', { id, site }),
    assistantChats: (id: string) => invoke('pages:assistant-chats', { id }),
    versions: (id: string) => invoke('pages:versions', { id }),
    restoreVersion: (id: string, at: number) => invoke('pages:restore-version', { id, at }),
    // A page's files: the computer does every read and write; a pick or save comes back as an `ask`
    // for YouCoded's own chooser, whose listing is answered only while that ask waits.
    files: (id: string, request: any) => invoke('pages:files', { id, request }),
    forgetFile: (id: string, connectionId: string, fileId: string) => invoke('pages:forget-file', { id, connectionId, fileId }),
    listFolder: (id: string, ask: string, folder: string) => invoke('pages:list-folder', { id, ask, folder }),
    refresh: (id: string) => invoke('pages:refresh', { id }),
    savedKeys: () => invoke('pages:saved-keys'),
    deletePage: (id: string, deleteAutomations: string[]) => invoke('pages:delete', { id, deleteAutomations }),
    deleteSavedKey: (service: string, address: string) => invoke('pages:delete-saved-key', { service, address }),
    // The request runs on the desktop, with the desktop's credential; only
    // the redacted answer crosses the socket.
    fetch: (id: string, request: any) => invoke('pages:fetch', { id, request }),
    // Desktop only: the computer refuses it from a phone (a bank sign-in opens a browser there).
    plaid: (id: string, request: any) => invoke('pages:plaid', { id, request }),
    // Desktop only: the computer refuses both from a phone (a program runs with the computer account's full access).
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
    // Camera video: the same route; its events arrive on the socket-event push.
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
    /** A `pages:socket-event` push from the computer. */
    push(event: PageSocketEvent): void {
      if ((event?.kind === 'state' && event.state === 'closed') || event?.kind === 'video-stopped') live.delete(event.socket);
      tell(event);
    },
    /** This browser's connection to the computer dropped. */
    connectionLost(): void {
      // Sockets and videos share this set; a video id starts with "lv_" (page-live-video.ts).
      for (const socket of [...live]) tell(socket.startsWith('lv_') ? { socket, kind: 'video-stopped', why: 'Lost the connection to your computer.' } : { socket, kind: 'state', state: 'closed', why: 'Lost the connection to your computer.' });
      live.clear();
    },
  };
}
