// claude-code.ts — Claude Code's own sign-in, read live, and installing it, one table entry each.
//
// WHY (2026-09-30 one-core R3-6): written twice. Both answer from THE COMPUTER's `claude` (a phone has no
// binary of its own). With no account object yet, status is `unknown`, which every reader treats as
// available: a screen must never grey a model out on the strength of a missing object. WHAT A PHONE SEES,
// before -> now: the same, including that a paired phone's page can already start the install on the
// computer (a question for Destin in the R3-6 report). Android's own app refuses it; that is not this door.
import { IPC } from '../../shared/backend-contract';
import { installClaude, nodeRefusal } from '../prerequisite-installer';
import { claudeSignIn } from '../claude-sign-in';
import { watchClaudeInstall, createSharedInstall } from '../claude-install-watcher';
import { defineChannel, type MainChannelDef } from './channel-def';

// One install at a time for every caller (see createSharedInstall). The first caller's ctx carries the progress broadcast; it reaches
// every window and phone anyway.
const sharedInstallRun = createSharedInstall<any, { success: boolean; error?: string }>(async (ctx) => {
  // WHY Node first (2026-10-02): setup no longer installs it for everyone, and Claude Code sessions cannot start
  // without it. Both doors, as before (the computer's handler and the phone's case each had this).
  const refusal = await nodeRefusal('to install Claude Code');
  if (refusal) return { success: false, error: refusal };
  // WHY the watcher (Install on Start redesign): the installer says nothing while it downloads, so the file it grows is read
  // and pushed to every window and phone as "84 of 212 MB". It only reports; any failure inside it is swallowed, and it is
  // always stopped (which sends the closing frame) however the install ends.
  let stopWatch: (() => void) | null = null;
  try { stopWatch = watchClaudeInstall({ emit: (p) => ctx.broadcast(IPC.CLAUDE_CODE_INSTALL_PROGRESS, p) }); } catch { /* benign: progress is optional; the install runs without it */ }
  try {
    const result = await installClaude();
    ctx.runtime?.claudeAccount?.invalidate();
    return result;
  } finally { try { stopWatch?.(); } catch { /* benign: stopping the watcher is best effort */ } }
});

export const claudeCodeChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.CLAUDE_CODE_STATUS, kind: 'handle',
    handler: async (opts, ctx) => {
      const account = ctx.runtime?.claudeAccount ?? null;
      if (opts?.refresh) account?.invalidate();
      const status = account ? await account.status() : { state: 'unknown' as const };
      // WHY (bug): the card learns the end of a sign-in only from this reply. A login that ended with
      // an error now says so here (an extra field; readers that ignore it are unaffected, and the
      // phone/Android use this same channel), so the card can stop waiting and show Try again.
      const signInFailed = claudeSignIn.lastFailure();
      return signInFailed ? { ...status, signInFailed } : status;
    },
  }),
  // The installer's own { success, error } is the answer; the cached "not-installed" is dropped so the card re-reads it.
  defineChannel({
    name: IPC.CLAUDE_CODE_INSTALL, kind: 'handle',
    handler: async (_p, ctx) => {
      return sharedInstallRun(ctx);
    },
  }),
  // Sign in again (card #236). Reuses first launch's `claude auth login` (claude-sign-in.ts). `desktopOnly`: a VISITING
  // phone is refused and told false (its card says "Sign in again from your host computer"); the Android app's own page
  // is the backend's owner and is let through, as for first-run sign-in. A thrown sentence reaches the card as-is.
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
