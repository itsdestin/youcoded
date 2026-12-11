// wall.ts — the wall:open / wall:close channels (pages sharing task 18, design 4.2), one table entry each.
//
// WHY the owner comes from the door: a token belongs to the window that opened it. The caller is read from the calling
// window itself, never from the request, so one window can never close another's document.
//
// WHY a phone is answered WALL_UNAVAILABLE (and not refused by the table): the decided phone policy (Destin, 2026-12-11,
// item 6) lets a paired phone call both channels, but the phone's transports (the remote browser's second listener and the
// Android app's fake address, tasks 20) are not built. Until they are, the answer tells the caller plainly that this host
// cannot serve a wall, and `capabilities.wall` is false there so a screen never asks: pages and previews keep their
// srcdoc frames exactly as before on those hosts. Task 20 replaces the remote branch below with the real transport.
import { IPC } from '../../shared/backend-contract';
import { windowOwnerKey, type SenderLike } from '../pages/page-owner';
import { getWallRegistry, type WallRegistry } from '../wall/wall-registry';
import { watchWallOwner } from '../wall/wall-owner';
import { defineChannel, type MainChannelDef } from './channel-def';

const UNAVAILABLE = { ok: false as const, code: 'WALL_UNAVAILABLE' as const, message: "This page can't be opened safely on this device right now." };

export function makeWallChannels(registry: () => WallRegistry = getWallRegistry): MainChannelDef[] {
  return [
    defineChannel({
      name: IPC.WALL_OPEN, kind: 'handle', remoteOnError: () => UNAVAILABLE,
      handler: (p, ctx) => {
        if (ctx.door === 'remote') return UNAVAILABLE;
        if (!ctx.sender) return { ok: false as const, code: 'NO_CALLER' as const, message: 'Could not tell which window is asking.' };
        if ((p?.kind !== 'page' && p?.kind !== 'html-preview') || typeof p?.document !== 'string') return { ok: false as const, code: 'BAD_REQUEST' as const, message: 'The document could not be opened.' };
        const sender = ctx.sender as SenderLike;
        const reg = registry();
        watchWallOwner(reg, sender);
        return reg.open({ kind: p.kind, document: p.document, ownerKey: windowOwnerKey(sender.id) });
      },
    }),
    defineChannel({
      name: IPC.WALL_CLOSE, kind: 'handle', remoteOnError: () => ({ ok: true as const }),
      handler: (p, ctx) => {
        if (ctx.door !== 'remote' && ctx.sender && typeof p?.token === 'string') registry().close(p.token, windowOwnerKey((ctx.sender as SenderLike).id));
        return { ok: true as const };
      },
    }),
  ];
}

export const wallChannels: MainChannelDef[] = makeWallChannels();
