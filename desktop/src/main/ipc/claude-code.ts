// claude-code.ts — Claude Code's own sign-in, read live, and installing it, one table entry each.
//
// Both answer from THE COMPUTER's `claude`. With no account object yet, status is `unknown`, which readers
// treat as available: never grey a model out on a missing object.
import { IPC } from '../../shared/backend-contract';
import { installClaude, nodeRefusal } from '../prerequisite-installer';
import { claudeSignIn } from '../claude-sign-in';
import { checkInternet } from '../network-check';
import { defineChannel, type MainChannelDef } from './channel-def';

export const claudeCodeChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.CLAUDE_CODE_STATUS, kind: 'handle',
    handler: async (opts, ctx) => {
      const account = ctx.runtime?.claudeAccount ?? null;
      if (opts?.refresh) account?.invalidate();
      const status = account ? await account.status() : { state: 'unknown' as const };
      // The card learns a sign-in ended only from this reply; a failure lets it stop waiting and offer Try again.
      const signInFailed = claudeSignIn.lastFailure();
      return signInFailed ? { ...status, signInFailed } : status;
    },
  }),
  // The installer's own { success, error } is the answer; the cached "not-installed" is dropped so the card re-reads it.
  defineChannel({
    name: IPC.CLAUDE_CODE_INSTALL, kind: 'handle',
    handler: async (_p, ctx) => {
      // WHY first: offline, the installer fails with its own shell command as the message.
      if (!(await checkInternet())) return { success: false, offline: true, error: 'No internet connection. Connect, then try again.' };
      // Node first: setup doesn't install it for everyone, and Claude Code sessions need it.
      const refusal = await nodeRefusal('to install Claude Code');
      if (refusal) return { success: false, error: refusal };
      const result = await installClaude();
      ctx.runtime?.claudeAccount?.invalidate();
      return result;
    },
  }),
  // Sign in again. `desktopOnly`: a visiting phone gets false (card says sign in from the host computer); the
  // Android app's own page is the owner and passes. A thrown sentence reaches the card as is.
  defineChannel({
    name: IPC.CLAUDE_CODE_SIGN_IN, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: false },
    handler: async (_p, ctx) => {
      const account = ctx.runtime?.claudeAccount;
      if (!account) return false;
      return claudeSignIn.signIn(account);
    },
  }),
  defineChannel({
    name: IPC.CLAUDE_CODE_CANCEL_SIGN_IN, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: false },
    handler: () => claudeSignIn.cancel(),
  }),
];
