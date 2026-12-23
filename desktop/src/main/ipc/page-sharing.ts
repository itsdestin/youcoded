// page-sharing.ts — the pageshare:* channels (pages sharing task 16), one table entry each, served to the
// computer's windows and to a paired phone alike.
//
// WHY every one is open to a phone (Destin, 2026-12-11, item 6): a phone shares, adds and updates pages through the
// same channels as the computer. What a phone still cannot do is decided in main, not by hiding a channel:
//  - a program line is refused at pages:approve (task 10), so adding a page from a phone never lets it run a program;
//  - the Open and Save windows would appear on the COMPUTER's screen, so choose-file and save-file answer a phone
//    with "use the file on this device" (a phone sends bytes through pageshare:upload, and gets the package back
//    from pageshare:package-bytes).
// Every handle (prepId, fileToken, inspectId) belongs to the caller that was given it. The caller is read from the
// DOOR (the calling window, or this phone's connection), never from the request.
import { IPC } from '../../shared/backend-contract';
import { clientOwnerKey, windowOwnerKey, type SenderLike } from '../pages/page-owner';
import { getPageSharingService, type Caller } from '../pages/sharing/sharing-service';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

const NOT_AVAILABLE = { ok: false as const, code: 'NOT_AVAILABLE', message: 'Sharing pages is not available on this host.' };
const FAILED = () => ({ ok: false as const, code: 'FAILED', message: 'Something went wrong. Try again.' });
const str = (v: unknown) => String(v ?? '');
import { isVisitor } from './file-gates';

/** The caller as the door knows it; null only if a door failed to say who is calling (the handler then refuses). */
function callerOf(ctx: MainChannelCtx): Caller | null {
  if (ctx.door === 'remote') return ctx.clientId ? { owner: clientOwnerKey(ctx.clientId), remote: true } : null;
  return ctx.sender ? { owner: windowOwnerKey((ctx.sender as SenderLike).id), remote: false, sender: ctx.sender } : null;
}
const NO_CALLER = { ok: false as const, code: 'NO_CALLER', message: 'Could not tell which window is asking.' };

export const pageSharingChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.PAGESHARE_PREPARE, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.prepare(c, str(p?.pageId)); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_DISCARD, kind: 'handle', remoteOnError: () => ({ ok: true as const }),
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); if (s && c) await s.discard(c, str(p?.prepId)); return { ok: true as const }; },
  }),
  defineChannel({
    name: IPC.PAGESHARE_PUBLISH, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => {
      const s = getPageSharingService(); const c = callerOf(ctx);
      if (!s) return NOT_AVAILABLE; if (!c) return NO_CALLER;
      return s.publish(c, { prepId: str(p?.prepId), who: p?.who === 'everyone' ? 'everyone' : 'private', includeEntries: p?.includeEntries === true });
    },
  }),
  defineChannel({
    name: IPC.PAGESHARE_PACKAGE_BYTES, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.packageBytes(c, str(p?.prepId)); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_SAVE_FILE, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.saveFile(c, str(p?.prepId), p?.includeEntries === true); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_CHOOSE_FILE, kind: 'handle', remoteOnError: FAILED,
    handler: async (_p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.chooseFile(c); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_UPLOAD, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.upload(c, p?.base64); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_INSPECT, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.inspect(c, p?.source); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_ADD, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => {
      const s = getPageSharingService(); const c = callerOf(ctx);
      if (!s) return NOT_AVAILABLE; if (!c) return NO_CALLER;
      return s.add(c, { inspectId: str(p?.inspectId), mode: p?.mode, projectName: typeof p?.projectName === 'string' ? p.projectName : undefined, tickedAutomations: p?.tickedAutomations });
    },
  }),
  defineChannel({
    name: IPC.PAGESHARE_UPDATES, kind: 'handle', remoteOnError: () => [],
    handler: async () => getPageSharingService()?.updates() ?? [],
  }),
  defineChannel({
    name: IPC.PAGESHARE_STATE, kind: 'handle', remoteOnError: FAILED,
    // WHY a plain read with the page id as text: main looks the page up by id itself (an unknown id is "no longer in your library"),
    // so a crafted request can name nothing but a page of this library.
    handler: async (p) => { const s = getPageSharingService(); return !s ? NOT_AVAILABLE : s.state(str(p?.pageId)); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_LISTING, kind: 'handle', remoteOnError: FAILED,
    // WHY the page id and not a listing id: main reads the listing id from that page's own share record, so a request can ask only
    // about a page of this library, never make the app fetch an arbitrary marketplace entry.
    handler: async (p) => { const s = getPageSharingService(); return !s ? NOT_AVAILABLE : s.listing(str(p?.pageId)); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_NOTES, kind: 'handle', remoteOnError: FAILED,
    handler: async (p) => { const s = getPageSharingService(); return !s ? NOT_AVAILABLE : s.notes(str(p?.pageId)); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_ANSWER_NOTES, kind: 'handle', remoteOnError: FAILED,
    // WHY only an explicit true allows, and never from a paired screen: this is what puts a stranger's words in
    // front of the assistant. Reading them and Don't use stay open to a phone.
    handler: async (p, ctx) => {
      if (p?.allow === true && isVisitor(ctx)) return { ok: false as const, code: 'FINISH_ON_COMPUTER', message: 'Finish on your computer.' };
      const s = getPageSharingService();
      return !s ? NOT_AVAILABLE : s.answerNotes(str(p?.pageId), p?.allow === true, str(p?.hash));
    },
  }),
  defineChannel({
    name: IPC.PAGESHARE_BROWSE, kind: 'handle', remoteOnError: FAILED,
    handler: async () => { const s = getPageSharingService(); return !s ? NOT_AVAILABLE : s.browse(); },
  }),
  defineChannel({
    name: IPC.PAGESHARE_UPDATE_APPLY, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => {
      const s = getPageSharingService(); const c = callerOf(ctx);
      if (!s) return NOT_AVAILABLE; if (!c) return NO_CALLER;
      return s.updateApply(c, { pageId: str(p?.pageId), choice: p?.choice, contentId: typeof p?.contentId === 'string' ? p.contentId : undefined });
    },
  }),
  defineChannel({
    name: IPC.PAGESHARE_KEEP_CHANGES, kind: 'handle', remoteOnError: FAILED,
    handler: async (p, ctx) => { const s = getPageSharingService(); const c = callerOf(ctx); return !s ? NOT_AVAILABLE : !c ? NO_CALLER : s.keepChanges(c, { pageId: str(p?.pageId), action: p?.action }); },
  }),
];
