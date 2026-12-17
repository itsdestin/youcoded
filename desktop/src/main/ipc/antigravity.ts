// antigravity.ts — this computer's Antigravity sign-in: read it, sign in with Google, cancel, sign out; and
// YouCoded's optional plugin inside Antigravity: is it there, add it, remove it. One table entry each.
//
// WHY desktopOnly for the sign-in: the Google page opens on the computer running YouCoded, so a visiting phone or browser cannot finish it
// (the same refusal Claude Code's and ChatGPT's sign-ins give; its card says to sign in on the host computer). Status is refused too, as
// "cannot tell": opening it would widen the pinned list of what a phone may call, which is Destin's decision (phone-open-set.test.ts).
// The plugin entries are refused for that same reason; a phone's card says to set Antigravity up on the computer. The first-use NOTICE is not
// here: a phone may accept it, as it does every other first-time notice, and the answer rides on session:create.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

const PLUGIN_UNAVAILABLE = { ok: false as const, reason: 'failed' as const };

export const antigravityChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.ANTIGRAVITY_STATUS, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: { state: 'unknown' as const } },
    handler: (opts, ctx) => ctx.runtime ? ctx.runtime.agy.account.status(opts?.refresh === true) : { state: 'unknown' as const },
  }),
  // A thrown sentence reaches the card as it is.
  defineChannel({
    name: IPC.ANTIGRAVITY_SIGN_IN, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: false },
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.account.signIn() : false,
  }),
  defineChannel({
    name: IPC.ANTIGRAVITY_CANCEL_SIGN_IN, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: false },
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.account.cancelSignIn() : false,
  }),
  defineChannel({
    name: IPC.ANTIGRAVITY_SIGN_OUT, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: false },
    handler: (_p, ctx) => ctx.runtime ? ctx.runtime.agy.account.signOut() : false,
  }),
  // null = cannot say (no runtime yet, or a phone): the card then shows nothing about the plugin.
  defineChannel({
    name: IPC.ANTIGRAVITY_PLUGIN_STATUS, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: null },
    handler: async (_p, ctx) => (await ctx.runtime?.agy.reporterPlugin?.status()) ?? null,
  }),
  defineChannel({
    name: IPC.ANTIGRAVITY_PLUGIN_INSTALL, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: PLUGIN_UNAVAILABLE },
    handler: async (_p, ctx) => (await ctx.runtime?.agy.reporterPlugin?.install()) ?? PLUGIN_UNAVAILABLE,
  }),
  defineChannel({
    name: IPC.ANTIGRAVITY_PLUGIN_REMOVE, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: PLUGIN_UNAVAILABLE },
    handler: async (_p, ctx) => (await ctx.runtime?.agy.reporterPlugin?.remove()) ?? PLUGIN_UNAVAILABLE,
  }),
];
