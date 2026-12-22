// "Sign in with OpenRouter": status, start, cancel. Sign-in opens the browser ON THE COMPUTER and listens
// there, so a phone cannot complete it: the phone policy answers `false`. status and cancel are real.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

export const openrouterChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.OPENROUTER_SIGN_IN_STATUS, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.openRouterSignIn?.status() ?? { state: 'idle' as const } }),
  defineChannel({
    name: IPC.OPENROUTER_SIGN_IN, kind: 'handle', remoteAllowed: false, refusal: { kind: 'reply', payload: false },
    handler: (_p, ctx) => ctx.runtime!.openRouterSignIn.signIn(),
  }),
  defineChannel({ name: IPC.OPENROUTER_CANCEL_SIGN_IN, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.openRouterSignIn ? ctx.runtime.openRouterSignIn.cancelSignIn() : false }),
];
