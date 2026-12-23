// chatgpt.ts — "Sign in with ChatGPT": status and the three verbs, one table entry each.
//
// `ctx.runtime.chatgptAuth` already has the kill switch applied (null = off). A phone is refused sign-in, whose
// browser tab and 127.0.0.1:1455 listener live on the computer. signIn() throws sentences shown as written.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

export const chatgptChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.CHATGPT_STATUS, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.chatgptAuth ? ctx.runtime.chatgptAuth.status() : { state: 'signed-out' as const } }),
  defineChannel({
    name: IPC.CHATGPT_SIGN_IN, kind: 'handle', remoteAllowed: false, refusal: { kind: 'reply', payload: false },
    handler: (_p, ctx) => ctx.runtime?.chatgptAuth ? ctx.runtime.chatgptAuth.signIn() : false,
  }),
  defineChannel({ name: IPC.CHATGPT_CANCEL_SIGN_IN, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.chatgptAuth ? ctx.runtime.chatgptAuth.cancelSignIn() : false }),
  defineChannel({ name: IPC.CHATGPT_SIGN_OUT, kind: 'handle', handler: (_p, ctx) => ctx.runtime?.chatgptAuth ? ctx.runtime.chatgptAuth.signOut() : false }),
];
