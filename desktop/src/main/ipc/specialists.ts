// specialists.ts — the specialists roster, the two model tiers, the card's Steer / Stop and the editor, one
// table entry each. All but the editor's three serve a phone too.
//
// Not gated on native.supported: a phone must still see the roster and answer a hire's ask.
// specialists:event is a push, not an entry.
import { shell } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { deleteSpecialist, readSpecialistDraft, saveSpecialist } from '../harness/specialists/personal-editor';
import { toListResult } from '../harness/specialists/catalog';
import { defineChannel, type MainChannelDef } from './channel-def';
import { forwarded, movingWords, watchFailureText } from './watched';

const NOT_CONNECTED = { ok: false as const, error: 'The assistant runtime isn’t connected.' };

export const specialistsChannels: MainChannelDef[] = [
  // list ALWAYS re-reads (catalog.reload) so a file dropped into a specialists folder a moment ago shows up
  // without a Refresh click; ensurePersonalFolder is opt-in (Settings' "Open folder" needs somewhere to open
  // the first time).
  defineChannel({
    name: IPC.SPECIALISTS_LIST, kind: 'handle',
    handler: async (opts, ctx) => {
      if (!ctx.runtime) return { definitions: [], skipped: [], folders: { personal: '', claudeUser: '' } };
      const { specialistCatalog } = ctx.runtime;
      if (opts?.ensurePersonalFolder) await specialistCatalog.ensurePersonalFolder();
      await specialistCatalog.reload(opts?.cwd);
      return toListResult(specialistCatalog.snapshot(opts?.cwd));
    },
  }),
  defineChannel({ name: IPC.SPECIALISTS_DELEGATED_GET, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.nativeHost.getDelegatedModels() : { budget: null, frontier: null } }),
  defineChannel({ name: IPC.SPECIALISTS_DELEGATED_SET, kind: 'handle', handler: ({ tier, binding }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.setDelegatedModel(tier, binding) : NOT_CONNECTED }),
  // Destin, watching deck W-13, 2026-12-07: full parity. Steer and interrupt on a chat another device runs go to that device (it checks the helper is in this chat).
  // (The helper-model tiers are an app-wide setting of each device, not a control of one chat, so they stay on the device they belong to.)
  defineChannel({ name: IPC.SPECIALISTS_STEER, kind: 'handle', peerAllowed: true, scope: 'session', watched: forwarded(({ childId, text }: { sessionId: string; childId: string; text: string }) => ({ childId, text }), (r) => ({ ok: false as const, error: watchFailureText(r) })), holdWhileMoving: { answer: (to) => ({ ok: false as const, error: movingWords(to) }) }, handler: ({ sessionId, childId, text }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.steerFromUser(sessionId, childId, text) : NOT_CONNECTED) }),
  defineChannel({ name: IPC.SPECIALISTS_INTERRUPT, kind: 'handle', peerAllowed: true, scope: 'session', watched: forwarded(({ childId }: { sessionId: string; childId: string }) => ({ childId }), (r) => ({ ok: false as const, error: watchFailureText(r) })), handler: ({ sessionId, childId }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.interruptFromUser(sessionId, childId) : NOT_CONNECTED) }),
  defineChannel({ name: IPC.SPECIALISTS_READ, kind: 'handle', desktopOnly: true, handler: ({ id, cwd }, ctx) => ctx.runtime ? readSpecialistDraft(ctx.runtime.specialistCatalog, id, cwd) : NOT_CONNECTED }),
  defineChannel({ name: IPC.SPECIALISTS_SAVE, kind: 'handle', desktopOnly: true, handler: (request, ctx) => ctx.runtime ? saveSpecialist(ctx.runtime.specialistCatalog, request) : NOT_CONNECTED }),
  defineChannel({ name: IPC.SPECIALISTS_DELETE, kind: 'handle', desktopOnly: true, handler: ({ id, cwd }, ctx) => ctx.runtime ? deleteSpecialist(ctx.runtime.specialistCatalog, id, cwd, (file) => shell.trashItem(file)) : NOT_CONNECTED }),
];
