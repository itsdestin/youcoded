// Ownership of live page sockets and videos. The owner (calling window or phone) is read from the
// door's own context, NEVER from the request, so none can touch another's; and both close when the
// window navigates, crashes or dies, or the phone drops.
import WebSocket from 'ws';
import { PAGE_SOCKET_CHANNELS, type PageSocketEvent } from '../../shared/pages-types';
import { LIVE_LIMITS, type PushResult, type SocketOwner } from './page-live-socket';
import type { getPagesService } from './pages-service';

type Service = NonNullable<ReturnType<typeof getPagesService>>;

/** The part of a window's webContents this file touches (a test hands in its own). */
export interface SenderLike {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  once(event: 'destroyed', l: () => void): unknown;
  on(event: 'did-start-navigation', l: (d: { isMainFrame?: boolean; isSameDocument?: boolean }) => void): unknown;
  on(event: 'render-process-gone', l: () => void): unknown;
}

export const windowOwnerKey = (webContentsId: number): string => `window:${webContentsId}`;
export const clientOwnerKey = (clientId: string): string => `client:${clientId}`;

const watched = new Set<number>();

/** Close a window's sockets on main-frame cross-document navigation (not a page's iframe or hash
 *  change), crash or destroy. Registered once per window. */
function watchSender(svc: Service, sender: SenderLike): void {
  if (watched.has(sender.id)) return;
  watched.add(sender.id);
  const key = windowOwnerKey(sender.id);
  const gone = () => svc.closeOwner(key); // sockets AND videos
  sender.once('destroyed', () => { gone(); watched.delete(sender.id); });
  sender.on('did-start-navigation', (d) => { if (d?.isMainFrame && !d.isSameDocument) gone(); });
  sender.on('render-process-gone', gone);
}

/** The owner for a call from a computer window. Events go to that window only. */
export function windowOwner(svc: Service, sender: SenderLike): SocketOwner {
  watchSender(svc, sender);
  return {
    key: windowOwnerKey(sender.id),
    push: (event: PageSocketEvent): PushResult => {
      // send() can throw for a frame being torn down, and in a timer that would crash main.
      try {
        if (sender.isDestroyed()) return 'gone';
        sender.send(PAGE_SOCKET_CHANNELS.event, event);
        return 'sent';
      } catch { return 'gone'; }
    },
  };
}

/** The part of a phone's connection the push needs. */
export interface RemotePagesClient {
  id: string;
  ws: Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send'>;
}

/** One client only: not broadcast(), and not replayed later. A client that stops reading loses this
 *  socket, never its connection. */
export function sendToClient(client: RemotePagesClient, event: PageSocketEvent): PushResult {
  if (client.ws.readyState !== WebSocket.OPEN) return 'gone';
  // The closing frame passes a backlog, or the page never learns it is closed.
  const closing = (event.kind === 'state' && event.state === 'closed') || event.kind === 'video-stopped';
  if (!closing && client.ws.bufferedAmount > LIVE_LIMITS.remoteBacklogBytes) return 'backed-up';
  // A throw here (timers, socket callbacks) is uncaught in main.
  try { client.ws.send(JSON.stringify({ type: PAGE_SOCKET_CHANNELS.event, payload: event })); } catch { return 'gone'; }
  return 'sent';
}
