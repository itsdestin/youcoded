// antigravity.ts — this computer's Antigravity sign-in: read it, sign in with Google, cancel, sign out. One table entry each.
//
// WHY desktopOnly for all four: the Google page opens on the computer running YouCoded, so a visiting phone or browser cannot finish it
// (the same refusal Claude Code's and ChatGPT's sign-ins give; its card says to sign in on the host computer). Status is refused too, as
// "cannot tell": opening it would widen the pinned list of what a phone may call, which is Destin's decision (phone-open-set.test.ts).
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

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
];
