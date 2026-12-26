// The pages:* channels, one table entry each, served to windows and phones. The `pages:changed` push
// lives with the service. Rule: no keys on the phone (it may only reuse a key saved on this computer);
// pages:fetch runs here with this computer's credential and only the redacted answer travels.
// `remoteOnError` shapes are what the Pages screens read, so keep them.
// Live sockets and video: owner tracking and clean-up are in pages/page-owner.ts.
import { IPC } from '../../shared/backend-contract';
import { getPagesService } from '../pages/pages-service';
import path from 'node:path';
import { getInboxService } from '../inbox/inbox-service';
import { inboxForPage } from '../inbox/page-view';
import { readFoldersAsync } from '../saved-folders';
import { PAGE_INBOX_REFUSED } from '../../shared/pages-types';
import type { SocketOwner } from '../pages/page-live-socket';
import { windowOwner, windowOwnerKey, clientOwnerKey, type SenderLike } from '../pages/page-owner';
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
/** The caller's owner key, without watching the window (approve only needs the name). */
function ownerKeyOf(ctx: MainChannelCtx): string | undefined {
  if (ctx.door === 'remote') return ctx.clientId ? clientOwnerKey(ctx.clientId) : undefined;
  return ctx.sender ? windowOwnerKey((ctx.sender as SenderLike).id) : undefined;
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
      if (!svc) return { ok: false, failure: { kind: 'unreadable', message: NOT_AVAILABLE } };
      return p?.dataOnly === true ? svc.store.getData(str(p?.id)) : svc.store.get(str(p?.id));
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
      (await getPagesService()?.approve(str(p?.id), (p?.keys ?? {}) as Record<string, string>, {
        remote: ctx.door === 'remote', addresses: (p?.addresses ?? {}) as Record<string, string>,
        // `folders`: a Choose folder token per folder line, spendable only by the window that chose it.
        folders: (p?.folders ?? {}) as Record<string, string>, ownerKey: ownerKeyOf(ctx),
        // The tick the card collected, one id per program line; main decides whether it is required (pages-service approve).
        acknowledgedPrograms: Array.isArray(p?.acknowledgedPrograms) ? (p.acknowledgedPrograms as unknown[]).filter((x): x is string => typeof x === 'string') : [],
      }))
        ?? { ok: false as const, message: NOT_AVAILABLE },
  }),
  defineChannel({
    name: IPC.PAGES_REMOVE_CONNECTION, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.removeConnection(str(p?.id), str(p?.connectionId))) ?? [],
  }),
  // "Open this website?" (pages-finish step 1). Both doors: a phone records "Don't ask
  // again" too (Destin, 2026-10-24), and opens the address itself (`open: false`) so it
  // appears on the phone, never on this computer's screen.
  defineChannel({
    name: IPC.PAGES_OPEN_WEBSITE, kind: 'handle',
    remoteOnError: (e) => ({ ok: false as const, message: msg(e), pages: [] }),
    handler: async (p, ctx) =>
      (await getPagesService()?.openWebsite(str(p?.id), str(p?.url), p?.remember === true, ctx.door === 'remote' ? false : p?.open !== false))
        ?? { ok: false as const, message: NOT_AVAILABLE, pages: [] },
  }),
  defineChannel({
    name: IPC.PAGES_FORGET_OPEN_SITE, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.forgetOpenSite(str(p?.id), str(p?.site))) ?? [],
  }),
  // The page's assistant (pages-finish step 3). Both doors: a phone opens the same page's chat and versions.
  defineChannel({
    name: IPC.PAGES_ASSISTANT_CHATS, kind: 'handle', remoteOnError: () => [],
    handler: async (p) => (await getPagesService()?.assistantChatsOf(str(p?.id))) ?? [],
  }),
  // Delete a page (Page settings). Open to a paired phone: Destin, step 4 after-build deck, Q-phones (2026-12-02), "Everything".
  defineChannel({
    name: IPC.PAGES_DELETE, kind: 'handle',
    handler: async (p) => {
      const svc = getPagesService();
      if (!svc) throw new Error(NOT_AVAILABLE);
      const del = Array.isArray(p?.deleteAutomations) ? p.deleteAutomations.map(str) : [];
      return svc.deletePage(str(p?.id), del);
    },
  }),
  defineChannel({
    name: IPC.PAGES_VERSIONS, kind: 'handle', remoteOnError: (e) => ({ ok: false as const, message: msg(e) }),
    handler: async (p) => (await getPagesService()?.listVersions(str(p?.id))) ?? { ok: false as const, message: NOT_AVAILABLE },
  }),
  defineChannel({
    name: IPC.PAGES_RESTORE_VERSION, kind: 'handle', remoteOnError: (e) => ({ ok: false as const, message: msg(e) }),
    handler: async (p) => {
      const at = Number(p?.at);
      if (!Number.isFinite(at)) return { ok: false as const, message: 'That version is no longer saved.' };
      return (await getPagesService()?.restoreVersion(str(p?.id), at)) ?? { ok: false as const, message: NOT_AVAILABLE };
    },
  }),
  // A page's files (pages-finish step 2). The caller is the DOOR's (window or phone), never the
  // request's, so a handle or an ask belongs to the screen that got it. A phone gets an `ask` for
  // YouCoded's own chooser instead of an Open window, and its listing (pages:list-folder) is
  // answered only while that ask waits. Choosing or changing a page's folder shows the computer's
  // Choose folder window, so those two are desktop only.
  defineChannel({
    name: IPC.PAGES_FILES, kind: 'handle',
    remoteOnError: (e) => ({ ok: false as const, op: 'read' as const, code: 'FAILED' as const, message: msg(e) }),
    handler: async (p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      const op = p?.request?.op ?? 'read';
      if (!svc) return { ok: false as const, op, code: 'UNSUPPORTED' as const, message: NOT_AVAILABLE };
      if (!owner) return { ok: false as const, op, code: 'FAILED' as const, message: NO_OWNER.message };
      return svc.files.call({ ownerKey: owner.key, remote: ctx.door === 'remote', sender: ctx.sender }, str(p?.id), (p?.request ?? {}) as never);
    },
  }),
  defineChannel({
    name: IPC.PAGES_CHOOSE_FOLDER, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      return svc && owner ? svc.files.chooseFolder({ ownerKey: owner.key, remote: false, sender: ctx.sender }) : { ok: false as const, message: NOT_AVAILABLE };
    },
  }),
  defineChannel({
    name: IPC.PAGES_SET_FOLDER, kind: 'handle', desktopOnly: true,
    handler: async (p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      return svc && owner ? svc.setFolder(str(p?.id), str(p?.connectionId), str(p?.token), owner.key) : [];
    },
  }),
  defineChannel({
    name: IPC.PAGES_FORGET_FILE, kind: 'handle', remoteOnError: failure,
    handler: async (p) => (await getPagesService()?.forgetFile(str(p?.id), str(p?.connectionId), str(p?.fileId))) ?? [],
  }),
  defineChannel({
    name: IPC.PAGES_LIST_FOLDER, kind: 'handle', remoteOnError: (e) => ({ ok: false as const, message: msg(e) }),
    handler: async (p, ctx) => {
      const svc = getPagesService();
      const owner = svc && ownerOf(svc, ctx);
      if (!svc || !owner) return { ok: false as const, message: NOT_AVAILABLE };
      return svc.files.listForAsk({ ownerKey: owner.key, remote: ctx.door === 'remote' }, str(p?.id), str(p?.ask), str(p?.folder));
    },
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
  defineChannel({
    name: IPC.PAGES_INBOX, kind: 'handle',
    remoteOnError: () => ({ ok: false as const, reason: PAGE_INBOX_REFUSED.unavailable }),
    handler: async (p) => {
      // The project's name as the app shows it: the person's own for the folder, else the folder's.
      // Never the picker's list: that reads, and on first use writes, while the main process waits.
      const folders = await readFoldersAsync();
      const named = (cwd: string) => folders.find((f) => f.path === cwd)?.nickname || path.basename(cwd) || cwd;
      return (await getPagesService()?.inbox(str(p?.id), () => {
        const inbox = getInboxService();
        return inbox ? inboxForPage(inbox.snapshot().items, named) : null;
      })) ?? { ok: false as const, reason: PAGE_INBOX_REFUSED.unavailable };
    },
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
