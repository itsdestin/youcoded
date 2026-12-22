// The pages:* channels, one table entry each, served to windows and phones. The `pages:changed` push
// lives with the service. Rule: no keys on the phone (it may only reuse a key saved on this computer);
// pages:fetch runs here with this computer's credential and only the redacted answer travels.
// `remoteOnError` shapes are what the Pages screens read, so keep them.
// Live sockets and video: owner tracking and clean-up are in pages/page-owner.ts.
import { IPC } from '../../shared/backend-contract';
import { getPagesService } from '../pages/pages-service';
import type { SocketOwner } from '../pages/page-live-socket';
import { windowOwner, clientOwnerKey, type SenderLike } from '../pages/page-owner';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

const NOT_AVAILABLE = 'Pages are not available on this host.';
const msg = (e: unknown) => (e as Error)?.message ?? String(e);
const failure = (e: unknown) => ({ ok: false, error: msg(e) });
const str = (v: unknown) => String(v ?? '');
const socketFailure = (e: unknown) => ({ ok: false as const, message: msg(e) });
// The owner comes from the door (window or phone connection), never the request, so no caller can name
// someone else's. Null means the door did not say who is calling: refuse.
function ownerOf(svc: NonNullable<ReturnType<typeof getPagesService>>, ctx: MainChannelCtx): SocketOwner | null {
  if (ctx.door === 'remote') {
    if (!ctx.clientId || !ctx.remote) return null;
    return { key: clientOwnerKey(ctx.clientId), push: ctx.remote.pageSocketPush };
  }
  return ctx.sender ? windowOwner(svc, ctx.sender as SenderLike) : null;
}
const NO_OWNER = { ok: false as const, message: 'Could not tell which window is asking.' };

export const pagesChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.PAGES_LIST, kind: 'handle', remoteOnError: failure,
    handler: async () => {
      const svc = getPagesService();
      if (!svc) return [];
      svc.ensureWatching();
      return svc.listAndWatch();
    },
  }),
  defineChannel({
    name: IPC.PAGES_GET, kind: 'handle',
    remoteOnError: (e) => ({ ok: false, failure: { kind: 'unreadable', message: msg(e) } }),
    handler: async (p) => {
      const svc = getPagesService();
      return svc ? svc.store.get(str(p?.id)) : { ok: false, failure: { kind: 'unreadable', message: NOT_AVAILABLE } };
    },
  }),
  defineChannel({
    name: IPC.PAGES_SET_PINNED, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.store.setPinned(str(p?.id), !!p?.pinned)) ?? [],
  }),
  defineChannel({
    name: IPC.PAGES_SET_DATA, kind: 'handle',
    remoteOnError: (e) => ({ ok: false, message: msg(e) }),
    handler: async (p) => {
      const svc = getPagesService();
      const e = p?.edit as { ageMs?: unknown; after?: unknown } | undefined;
      const edit = typeof e?.ageMs === 'number' ? { ageMs: e.ageMs, ...(typeof e.after === 'string' ? { after: e.after } : {}) } : undefined;
      return svc ? svc.store.setData(str(p?.id), p?.data, edit) : { ok: false, message: NOT_AVAILABLE };
    },
  }),
  // `remote` enforces "no keys on the phone": it comes from the door, never the payload.
  defineChannel({
    name: IPC.PAGES_APPROVE, kind: 'handle',
    remoteOnError: (e) => ({ ok: false, message: msg(e) }),
    // `addresses`: the address the person allowed per device line, re-checked in main (page-device-address.ts).
    handler: async (p, ctx) =>
      (await getPagesService()?.approve(str(p?.id), (p?.keys ?? {}) as Record<string, string>, { remote: ctx.door === 'remote', addresses: (p?.addresses ?? {}) as Record<string, string> }))
        ?? { ok: false as const, message: NOT_AVAILABLE },
  }),
  defineChannel({
    name: IPC.PAGES_REMOVE_CONNECTION, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.removeConnection(str(p?.id), str(p?.connectionId))) ?? [],
  }),
  defineChannel({
    name: IPC.PAGES_REFRESH, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.refresh(str(p?.id))) ?? [],
  }),
  defineChannel({
    name: IPC.PAGES_SAVED_KEYS, kind: 'handle', remoteOnError: failure,
    handler: async () => (await getPagesService()?.savedKeys()) ?? [],
  }),
  defineChannel({
    name: IPC.PAGES_DELETE_SAVED_KEY, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.deleteSavedKey(str(p?.service), str(p?.address))) ?? [],
  }),
  defineChannel({
    name: IPC.PAGES_FETCH, kind: 'handle',
    remoteOnError: (e) => ({ ok: false, reason: 'network', message: msg(e) }),
    handler: async (p) =>
      (await getPagesService()?.fetch(str(p?.id), p?.request ?? { url: '' }))
        ?? { ok: false as const, reason: 'network' as const, message: NOT_AVAILABLE },
  }),
  // A bank sign-in opens a browser on this computer, so desktop only.
  defineChannel({
    name: IPC.PAGES_PLAID, kind: 'handle', desktopOnly: true,
    handler: async (p) =>
      (await getPagesService()?.plaid(str(p?.id), p?.request))
        ?? { ok: false as const, op: 'status' as const, code: 'UNAVAILABLE', message: NOT_AVAILABLE },
  }),
  // Programs from a page's folder run with the account's full access: desktop only. Opening it to
  // phones is the owner's decision (phone-open-channels.json). The calling window owns what it starts.
  defineChannel({
    name: IPC.PAGES_RUN_PROGRAM, kind: 'handle', desktopOnly: true,
    handler: async (p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      if (!svc) return { ok: false as const, reason: NOT_AVAILABLE };
      return owner ? svc.runProgram(owner.key, str(p?.id), str(p?.file), typeof p?.input === 'string' ? p.input : '') : { ok: false as const, reason: NO_OWNER.message };
    },
  }),
  defineChannel({
    name: IPC.PAGES_STOP_PROGRAMS, kind: 'handle', desktopOnly: true,
    handler: async (p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      return svc && owner ? svc.stopPrograms(owner.key, str(p?.id)) : { ok: true as const };
    },
  }),
  defineChannel({
    name: IPC.PAGES_SOCKET_OPEN, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      return !svc ? { ok: false as const, message: NOT_AVAILABLE } : owner ? svc.sockets.open(owner, p ?? {}) : NO_OWNER;
    },
  }),
  defineChannel({
    name: IPC.PAGES_SOCKET_SEND, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => { const s = getPagesService(); const o = s && ownerOf(s, ctx); return !s ? { ok: false as const, message: NOT_AVAILABLE } : o ? s.sockets.send(o.key, p ?? {}) : NO_OWNER; },
  }),
  defineChannel({
    name: IPC.PAGES_SOCKET_CLOSE, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => { const s = getPagesService(); const o = s && ownerOf(s, ctx); return !s ? { ok: false as const, message: NOT_AVAILABLE } : o ? s.sockets.close(o.key, p ?? {}) : NO_OWNER; },
  }),
  defineChannel({
    name: IPC.PAGES_SOCKET_PING, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => { const s = getPagesService(); const o = s && ownerOf(s, ctx); return !s ? { ok: false as const, message: NOT_AVAILABLE } : o ? s.sockets.ping(o.key, p ?? {}) : NO_OWNER; },
  }),
  // Camera video events ride the same push (pages:socket-event).
  defineChannel({
    name: IPC.PAGES_VIDEO_START, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => { const s = getPagesService(); const o = s && ownerOf(s, ctx); return !s ? { ok: false as const, message: NOT_AVAILABLE } : o ? s.videos.start(o, p ?? {}) : NO_OWNER; },
  }),
  defineChannel({
    name: IPC.PAGES_VIDEO_STOP, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => { const s = getPagesService(); const o = s && ownerOf(s, ctx); return !s ? { ok: false as const, message: NOT_AVAILABLE } : o ? s.videos.stop(o.key, p ?? {}) : NO_OWNER; },
  }),
  defineChannel({
    name: IPC.PAGES_VIDEO_PING, kind: 'handle', remoteOnError: socketFailure,
    handler: async (p, ctx) => { const s = getPagesService(); const o = s && ownerOf(s, ctx); return !s ? { ok: false as const, message: NOT_AVAILABLE } : o ? s.videos.ping(o.key, p ?? {}) : NO_OWNER; },
  }),
];
