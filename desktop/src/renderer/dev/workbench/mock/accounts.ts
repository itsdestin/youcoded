import type { ChatGptAccountStatus } from '../../../../shared/chatgpt-types';
import type { AgyAccountStatus } from '../../../../shared/agy-account-types';
import type { AgyReporterStatus } from '../../../../shared/agy-notice';
import type { ClaudeAccountStatus } from '../../../../shared/claude-account-types';
import type { MockContext } from './context';
import { chatgptUsageFixture, chatgptPlanPin } from './usage';

// Workbench fake: provider sign-ins, web search keys and the network.

export function createAccountMocks(ctx: MockContext) {
  const { store, openrouterKey } = ctx;
  // Sign in with ChatGPT, pinned by `?chatgpt=` (signed-out | waiting | signed-in | free | blocked; default
  // signed-in Plus, so the picker shows plan models). Unpinned, Sign in finishes after ~2.5s.
  const chatgptPin = chatgptPlanPin();
  const CHATGPT_SIGNED_IN: ChatGptAccountStatus = {
    state: 'signed-in', email: 'destin@example.com', plan: 'plus',
    usage: chatgptUsageFixture(),
  };
  // `?chatgpt=free`: the plan with one 30-day window (chatgptUsageFixture).
  const CHATGPT_SIGNED_IN_FREE: ChatGptAccountStatus = {
    state: 'signed-in', email: 'destin@example.com', plan: 'free',
    usage: chatgptUsageFixture(),
  };
  // `official`: signed in with no plan name or bars; `reauth`: the one-time "sign in again".
  const chatgptAccount: { status: ChatGptAccountStatus } = { status:
    chatgptPin === 'official' ? { state: 'signed-in', email: 'destin@example.com', plan: '', usage: null, route: 'official' }
    : chatgptPin === 'reauth' ? { state: 'signed-out', reauth: true }
    : chatgptPin === 'signed-out' ? { state: 'signed-out' }
    : chatgptPin === 'expired' ? { state: 'signed-out', expired: true }
    : chatgptPin === 'waiting' ? { state: 'waiting' }
    : chatgptPin === 'blocked' ? { state: 'blocked', email: 'destin@example.com', reason: 'Your workspace admin has turned off Codex for this account.' }
    : chatgptPin === 'free' ? CHATGPT_SIGNED_IN_FREE
    : CHATGPT_SIGNED_IN };
  let chatgptTimer: ReturnType<typeof setTimeout> | null = null;
  const chatgpt = {
    // The card is gated on `supported === true`.
    supported: true,
    status: async () => chatgptAccount.status,
    signIn: async () => {
      if (store.refuseWrites) return false;
      chatgptAccount.status = { state: 'waiting' };
      if (chatgptTimer) clearTimeout(chatgptTimer);
      // A pinned state stays pinned, so a shot of "waiting" cannot resolve mid-capture.
      if (!chatgptPin) chatgptTimer = setTimeout(() => { chatgptAccount.status = CHATGPT_SIGNED_IN; }, 2500);
      return true;
    },
    cancelSignIn: async () => {
      if (chatgptTimer) clearTimeout(chatgptTimer);
      chatgptTimer = null;
      chatgptAccount.status = { state: 'signed-out' };
      return true;
    },
    signOut: async () => {
      if (store.refuseWrites) return false;
      chatgptAccount.status = { state: 'signed-out' };
      return true;
    },
  };
  // `?openrouterSignIn=waiting
  // failed` pins the card; unpinned it finishes after 2.5s and saves a key.
  const openrouterSignInPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('openrouterSignIn') : null;
  let openrouterSignIn: { state: 'idle' | 'waiting' | 'failed'; message?: string } =
    openrouterSignInPin === 'waiting' ? { state: 'waiting' }
    : openrouterSignInPin === 'failed' ? { state: 'failed', message: 'Sign-in timed out. Try again when you are ready.' }
    : { state: 'idle' };
  let openrouterSignInTimer: ReturnType<typeof setTimeout> | null = null;
  const openrouter = {
    supported: true,
    status: async () => openrouterSignIn,
    signIn: async () => {
      if (store.refuseWrites) return false;
      openrouterSignIn = { state: 'waiting' };
      if (openrouterSignInTimer) clearTimeout(openrouterSignInTimer);
      if (!openrouterSignInPin) {
        openrouterSignInTimer = setTimeout(() => { openrouterKey.saved = true; openrouterSignIn = { state: 'idle' }; }, 2500);
      }
      return true;
    },
    cancelSignIn: async () => {
      if (openrouterSignInTimer) clearTimeout(openrouterSignInTimer);
      openrouterSignInTimer = null;
      openrouterSignIn = { state: 'idle' };
      return true;
    },
  };
  // Claude Code's sign-in, pinned by `?claudeCode=` (signed-in 
  //  signed-out 
  //  apikey 
  //  not-installed 
  // 
  // unknown). Default signed-in Max, or every Claude row in the model picker greys out.
  const claudeCodePin = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('claudeCode')
    : null;
  let claudeCodeStatus: ClaudeAccountStatus =
    claudeCodePin === 'signed-out' ? { state: 'signed-out' }
    : claudeCodePin === 'not-installed' ? { state: 'not-installed' }
    : claudeCodePin === 'unknown' ? { state: 'unknown' }
    : claudeCodePin === 'apikey' ? { state: 'signed-in', apiKey: true }
    // A sign-in that has run out (the CLI still says loggedIn; replies fail).
    : claudeCodePin === 'expired' ? { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-11-16T08:29:49.037Z', expired: true }
    : { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-11-23T08:29:49.037Z' };
  // `?signIn=waiting` pins "finish in your browser"; unpinned it finishes after 2.5s.
  const signInPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('signIn') : null;
  let claudeSignInTimer: ReturnType<typeof setTimeout> | null = null;
  // `?signIn=failed`: the login process exited early; same words as main's SIGN_IN_ENDED_MESSAGE.
  let claudeSignInFailed: string | null = null;
  const installListeners = new Set<(p: any) => void>();
  let lastInstallFrame: any = null;
  const claudeCode = { status: async () => (claudeSignInFailed ? { ...claudeCodeStatus, signInFailed: claudeSignInFailed } : claudeCodeStatus),
    // The first-launch browser sign-in, offered again from the chat and Settings.
    signIn: async () => {
      if (claudeSignInTimer) clearTimeout(claudeSignInTimer);
      claudeSignInFailed = null;
      if (signInPin === 'failed') {
        claudeSignInTimer = setTimeout(() => { claudeSignInFailed = 'Claude Code ended the sign-in before it finished.'; }, 300);
      } else if (signInPin !== 'waiting') {
        claudeSignInTimer = setTimeout(() => { claudeCodeStatus = { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-12-17T08:29:49.037Z' }; }, 2500);
      }
      return true;
    },
    cancelSignIn: async () => { if (claudeSignInTimer) clearTimeout(claudeSignInTimer); claudeSignInTimer = null; return true; },
    // A short wait, then installed but signed out, as a real install leaves it. `?ccInstall=fail` is refused;
    // the wait states never finish, with progress frozen so pictures are deterministic (`wait` = known total,
    // `wait-unknown` = no total, `wait-blind` = nothing seen yet).
    install: async () => {
      const pin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('ccInstall') : null;
      if (pin === 'wait' || pin === 'wait-unknown' || pin === 'wait-blind') {
        const frame = pin === 'wait' ? { running: true, receivedBytes: 84_000_000, totalBytes: 212_000_000 }
          : pin === 'wait-unknown' ? { running: true, receivedBytes: 84_000_000, totalBytes: null }
          : { running: true, receivedBytes: null, totalBytes: null };
        lastInstallFrame = frame;
        for (const l of installListeners) l(frame);
        await new Promise(() => {});
      }
      await new Promise((resolve) => setTimeout(resolve, pin === 'fail' ? 0 : 2500));
      if (pin === 'fail') return { success: false, error: 'The download did not finish. Check your internet connection.' };
      claudeCodeStatus = { state: 'signed-out' };
      return { success: true };
    },
    onInstallProgress: (cb: (p: any) => void) => {
      installListeners.add(cb);
      // A screen that mounts after the install began still sees where it stands.
      if (lastInstallFrame) cb(lastInstallFrame);
      return () => { installListeners.delete(cb); };
    },
  };
  // Antigravity's Google sign-in: `?antigravity=signed-out
  // not-installed
  // unknown`; `?signIn=` works too.
  const agyPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('antigravity') : null;
  // `?agyInstallHere=0`: no installer for this system, so link Google's install page.
  const agyInstallHere = typeof location === 'undefined' || new URLSearchParams(location.search).get('agyInstallHere') !== '0';
  const agyAccount: { status: AgyAccountStatus } = { status: { state: agyPin === 'signed-out' || agyPin === 'not-installed' || agyPin === 'unknown' ? agyPin : 'signed-in', ...(agyInstallHere ? { installHere: true as const } : {}) } };
  let agyTimer: ReturnType<typeof setTimeout> | null = null;
  // YouCoded's plugin inside Antigravity: `?agyPlugin=removed
  // waiting`.
  const pluginPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('agyPlugin') : null;
  let agyPlugin: AgyReporterStatus = { accepted: pluginPin !== 'waiting', installed: pluginPin === null, enabled: pluginPin === null };
  const antigravity = {
    status: async () => agyAccount.status,
    signIn: async () => {
      if (agyTimer) clearTimeout(agyTimer);
      agyAccount.status = { state: 'signed-out', signingIn: true };
      if (signInPin === 'failed') agyTimer = setTimeout(() => { agyAccount.status = { state: 'signed-out', signInFailed: 'Antigravity ended the sign-in before it finished.' }; }, 300);
      else if (signInPin !== 'waiting') agyTimer = setTimeout(() => { agyAccount.status = { state: 'signed-in' }; }, 2500);
      return true;
    },
    cancelSignIn: async () => { if (agyTimer) clearTimeout(agyTimer); agyTimer = null; agyAccount.status = { state: 'signed-out' }; return true; },
    signOut: async () => { if (store.refuseWrites) return false; agyAccount.status = { state: 'signed-out' }; return true; },
    // `?agyInstall=fail` answers with the installer's own words, as main does.
    install: async (_opts?: { noticeAccepted?: boolean }) => {
      await new Promise((r) => setTimeout(r, 1500));
      if (new URLSearchParams(location.search).get('agyInstall') === 'fail') return { success: false, error: 'Fatal: Could not connect to the release server to download the manifest. Please check your internet connection or firewall settings.' };
      agyAccount.status = { state: 'signed-out', installHere: true };
      return { success: true };
    },
    pluginStatus: async () => agyPlugin,
    installPlugin: async () => { if (store.refuseWrites) return { ok: false as const, reason: 'failed' as const }; agyPlugin = { accepted: true, installed: true, enabled: true }; return { ok: true as const }; },
    removePlugin: async () => { if (store.refuseWrites) return { ok: false as const, reason: 'failed' as const }; agyPlugin = { accepted: true, installed: false, enabled: false }; return { ok: true as const }; },
  };
  // `?online=0` = offline.
  const network = {
    check: async () => ({ online: typeof location === 'undefined' || new URLSearchParams(location.search).get('online') !== '0' }),
  };
  // Two web search backends, neither keyed; `test` accepts any key.
  const searchKeys = new Set<string>();
  const search = {
    list: async () => [
      { id: 'tavily', label: 'Tavily', hasKey: searchKeys.has('tavily') },
      { id: 'exa', label: 'Exa', hasKey: searchKeys.has('exa') },
    ],
    test: async (_id: string, key: string) => ({ ok: key.trim().length > 8, message: key.trim().length > 8 ? 'Connected.' : 'That key is too short to be valid.' }),
    setKey: async (id: string) => { if (store.refuseWrites) throw new Error('refused'); searchKeys.add(id); return true; },
    removeKey: async (id: string) => { if (store.refuseWrites) throw new Error('refused'); searchKeys.delete(id); return true; },
  };
  return { agyAccount, chatgptAccount, chatgpt, antigravity, openrouter, claudeCode, network, search };
}
