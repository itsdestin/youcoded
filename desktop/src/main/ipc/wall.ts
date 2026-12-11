// wall.ts — the wall:open / wall:close channels (pages sharing task 18, design 4.2), one table entry each.
//
// WHY the owner comes from the door: a token belongs to the window that opened it. The caller is read from the calling
// window itself, never from the request, so one window can never close another's document.
//
// WHY a phone door can still be answered WALL_UNAVAILABLE (and is not refused by the table): the decided phone policy
// (Destin, 2026-12-11, item 6) lets a paired phone call both channels. Task 20 gave the phone door a real transport (the
// second-port listener, main/wall/wall-http-server.ts); when that listener is not running (remote access off, port taken)
// the answer says plainly that this host cannot serve a wall and `capabilities.wall` is false there, so a screen never asks.
// A phone's document is owned by its connection (`client:<id>`), so it is closed when that connection drops.
import { IPC } from '../../shared/backend-contract';
import { windowOwnerKey, clientOwnerKey, type SenderLike } from '../pages/page-owner';
import { getWallRegistry, type WallRegistry } from '../wall/wall-registry';
import { watchWallOwner } from '../wall/wall-owner';
import { defineChannel, type MainChannelDef } from './channel-def';

const UNAVAILABLE = { ok: false as const, code: 'WALL_UNAVAILABLE' as const, message: "This page can't be opened safely on this device right now." };

export function makeWallChannels(registry: () => WallRegistry = getWallRegistry): MainChannelDef[] {
  return [
    defineChannel({
      name: IPC.WALL_OPEN, kind: 'handle', remoteOnError: () => UNAVAILABLE,
      handler: (p, ctx) => {
        if (ctx.door === 'remote') {
          const wall = ctx.remote?.wall, port = wall?.port();
          if (!wall || !port || !ctx.clientId) return UNAVAILABLE;
          // WHY (review 3, finding 6): a token is always bound to the address that opened it; when the host cannot say what that address is, nothing is minted.
          const peer = wall.peer();
          if (!peer) return UNAVAILABLE;
          if ((p?.kind !== 'page' && p?.kind !== 'html-preview') || typeof p?.document !== 'string') return { ok: false as const, code: 'BAD_REQUEST' as const, message: 'The document could not be opened.' };
          const r = registry().open({ kind: p.kind, document: p.document, ownerKey: clientOwnerKey(ctx.clientId), peer });
          // WHY a path and a port, not a whole address: the screen composes the address from the one it reached the app at (remote-wall.ts).
          return r.ok ? { ok: true as const, token: r.token, url: `/w/${r.token}`, port } : r;
        }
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
        if (typeof p?.token !== 'string') return { ok: true as const };
        if (ctx.door === 'remote') { if (ctx.clientId) registry().close(p.token, clientOwnerKey(ctx.clientId)); }
        else if (ctx.sender) registry().close(p.token, windowOwnerKey((ctx.sender as SenderLike).id));
        return { ok: true as const };
      },
    }),
  ];
}

export const wallChannels: MainChannelDef[] = makeWallChannels();
