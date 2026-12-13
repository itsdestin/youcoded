// media.ts — the media channels (card 267, design §11): answer the money card, and look up / read a made file by media id.
//
// Every entry is desktopOnly for now. WHY: whether a paired phone may approve spending and see made files is Destin's open question
// (deck row Q-b-paired-phone); the pinned phone-open list only grows on his word. The computer's own windows and the Android app (the
// door's owner) are unaffected. If he allows it: drop `desktopOnly`, add the three names to tests/fixtures/phone-open-channels.json, and
// pass `remote: ctx.door === 'remote'` (already done below) so a phone's 10 MB ceiling applies.
import { IPC } from '../../shared/backend-contract';
import { getMediaSupport } from '../media/service';
import { defineChannel, type MainChannelDef } from './channel-def';

const support = () => { const s = getMediaSupport(); if (!s) throw new Error('media is not ready'); return s; };

export const mediaChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MEDIA_ANSWER, kind: 'handle', desktopOnly: true, handler: (p) => support().answer(p) }),
  defineChannel({ name: IPC.MEDIA_INFO, kind: 'handle', desktopOnly: true, handler: (p) => support().info(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_READ, kind: 'handle', desktopOnly: true, handler: (p, ctx) => support().read(p?.sessionId, p?.mediaId, { remote: ctx.door === 'remote' }) }),
];
