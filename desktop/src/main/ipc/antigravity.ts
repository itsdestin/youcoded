// This computer's Antigravity sign-in and YouCoded's optional plugin inside Antigravity.
// Sign-in is desktopOnly: the Google page opens on this computer. STATUS is read-only and open to phones.
// Opening more to phones is an owner decision (phone-open-set.test.ts).
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

const INSTALL_UNAVAILABLE = { success: false as const, error: 'Install Antigravity on the computer running YouCoded.' };
const PLUGIN_UNAVAILABLE = { ok: false as const, reason: 'failed' as const };

/** Phones only: each fresh status ask starts an `agy` process. */
const PHONE_STATUS_CHECK_MS = 60_000;
let lastPhoneCheck = Number.NEGATIVE_INFINITY;

/** A phone re-asks on every open; between fresh asks it gets the last reading. */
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
      // willCheck first: an ask that would be skipped must not use up the phones' minute.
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
  // desktopOnly: installs a program on this computer.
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
