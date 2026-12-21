// antigravity.ts — this computer's Antigravity sign-in: read it, sign in with Google, cancel, sign out; and
// YouCoded's optional plugin inside Antigravity: is it there, add it, remove it. One table entry each.
//
// WHY desktopOnly for the sign-in: the Google page opens on the computer running YouCoded, so a visiting phone or browser cannot finish it
// (the same refusal Claude Code's and ChatGPT's sign-ins give; its card says to sign in on the host computer). The STATUS is open to a phone
// (Destin, Antigravity after-walkthrough Q-phone-status 2026-12-18, "both"): it only reads, so a phone stops showing "cannot tell".
// The plugin entries stay refused (widening the pinned list is Destin's decision, phone-open-set.test.ts); a phone's card says to set
// Antigravity up on the computer. The first-use NOTICE is not
// here: a phone may accept it, as it does every other first-time notice, and the answer rides on session:create.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

const INSTALL_UNAVAILABLE = { success: false as const, error: 'Install Antigravity on the computer running YouCoded.' };
const PLUGIN_UNAVAILABLE = { ok: false as const, reason: 'failed' as const };

/** How often phones may make the computer ask Antigravity afresh (each ask starts a short `agy` process). The computer's own Settings is not limited. */
const PHONE_STATUS_CHECK_MS = 60_000;
let lastPhoneCheck = Number.NEGATIVE_INFINITY;

/** WHY limited for phones only: a phone's page can re-ask on every open, and each fresh ask runs a program on the computer; in between it gets
 *  the last reading, which every fresh ask (any window's) keeps current. */
function phoneMayCheck(): boolean {
  const now = Date.now();
  if (now - lastPhoneCheck < PHONE_STATUS_CHECK_MS) return false;
  lastPhoneCheck = now;
  return true;
}

export const antigravityChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.ANTIGRAVITY_STATUS, kind: 'handle',
    handler: (opts, ctx) => {
      if (!ctx.runtime) return { state: 'unknown' as const };
      // WHY willCheck first: a fresh ask Antigravity would skip anyway (a sign-in under way) must not use up the phones' minute.
      const refresh = opts?.refresh === true && (ctx.door !== 'remote' || (ctx.runtime.agy.account.willCheck() && phoneMayCheck()));
      return ctx.runtime.agy.account.status(refresh);
    },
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
  // WHY desktopOnly: it installs a program on the computer running YouCoded; a visiting phone's card is hidden and is told to use the computer.
  defineChannel({
    name: IPC.ANTIGRAVITY_INSTALL, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: INSTALL_UNAVAILABLE },
    handler: async (opts, ctx) => (await ctx.runtime?.agy.install({ noticeAccepted: opts?.noticeAccepted === true })) ?? INSTALL_UNAVAILABLE,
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
