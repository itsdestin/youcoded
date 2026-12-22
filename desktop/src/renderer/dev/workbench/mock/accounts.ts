import type { ChatGptAccountStatus } from '../../../../shared/chatgpt-types';
import type { AgyAccountStatus } from '../../../../shared/agy-account-types';
import type { AgyReporterStatus } from '../../../../shared/agy-notice';
import type { ClaudeAccountStatus } from '../../../../shared/claude-account-types';
import type { MockContext } from './context';
import { chatgptUsageFixture, chatgptPlanPin } from './usage';

// Workbench fake: provider sign-ins, web search keys and the network.

export function createAccountMocks(ctx: MockContext) {
  const { store, openrouterKey } = ctx;
  // ── Sign in with ChatGPT ───────────────────────────────────────────────────
  // The account state machine (shared/chatgpt-types.ts), pinned by `?chatgpt=`
  // (signed-out | waiting | signed-in | free | blocked; default signed-in on a
  // Plus plan so the model picker shows the plan's models, and `free` for the
  // one-30-day-window plan). Without a pin, Sign in walks
  // signed-out → waiting → signed-in on its own after ~2.5s, which is what a
  // reviewer clicking through the Settings row should see.
  const chatgptPin = chatgptPlanPin();
  const CHATGPT_SIGNED_IN: ChatGptAccountStatus = {
    state: 'signed-in', email: 'destin@example.com', plan: 'plus',
    usage: chatgptUsageFixture(),
  };
  // `?chatgpt=free` — the same signed-in card, but on the plan that reports one
  // 30-day window (see chatgptUsageFixture). This is the only way to see the
  // free plan's single-chip / single-bar screens without a real free account.
  const CHATGPT_SIGNED_IN_FREE: ChatGptAccountStatus = {
    state: 'signed-in', email: 'destin@example.com', plan: 'free',
    usage: chatgptUsageFixture(),
  };
  // `?chatgpt=official` / `reauth`: the official route's signed-in card (no
  // plan name, no bars — it cannot read them) and the one-time "sign in again"
  // a sign-in made the old way shows after the switch.
  const chatgptAccount: { status: ChatGptAccountStatus } = { status:
    chatgptPin === 'official' ? { state: 'signed-in', email: 'destin@example.com', plan: '', usage: null, route: 'official' }
    : chatgptPin === 'reauth' ? { state: 'signed-out', reauth: true }
    : chatgptPin === 'signed-out' ? { state: 'signed-out' }
    : chatgptPin === 'expired' ? { state: 'signed-out', expired: true } // card #236
    : chatgptPin === 'waiting' ? { state: 'waiting' }
    : chatgptPin === 'blocked' ? { state: 'blocked', email: 'destin@example.com', reason: 'Your workspace admin has turned off Codex for this account.' }
    : chatgptPin === 'free' ? CHATGPT_SIGNED_IN_FREE
    : CHATGPT_SIGNED_IN };
  let chatgptTimer: ReturnType<typeof setTimeout> | null = null;
  const chatgpt = {
    // The renderer gates the card on `supported === true` (the native.supported
    // pattern; review R1-9) — without this every workbench shot and the
    // acceptance deck would come back cardless for a tooling reason.
    supported: true,
    status: async () => chatgptAccount.status,
    signIn: async () => {
      if (store.refuseWrites) return false;
      chatgptAccount.status = { state: 'waiting' };
      if (chatgptTimer) clearTimeout(chatgptTimer);
      // A pinned state stays pinned — a review shot of "waiting" must not
      // resolve itself while the rig is still cutting crops.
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
  // ── Sign in with OpenRouter ───────────────────────────────────────────────
  // `?openrouterSignIn=waiting|failed` pins the card mid-round-trip. Unpinned,
  // a sign-in "finishes" after 2.5 s and saves a key that verifies, like the
  // real one (design §3.5).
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
  // ── Claude Code's own sign-in ──────────────────────────────────────────────
  // Pinned by `?claudeCode=` (signed-in | signed-out | apikey | not-installed |
  // unknown). Default signed-in on a Max plan, because that is the ordinary
  // install every other workbench shot assumes — a default of anything else
  // would grey out every Claude row in the model picker for a tooling reason,
  // which is exactly the bug this whole channel exists to fix (2026-09-09).
  const claudeCodePin = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('claudeCode')
    : null;
  let claudeCodeStatus: ClaudeAccountStatus =
    claudeCodePin === 'signed-out' ? { state: 'signed-out' }
    : claudeCodePin === 'not-installed' ? { state: 'not-installed' }
    : claudeCodePin === 'unknown' ? { state: 'unknown' }
    : claudeCodePin === 'apikey' ? { state: 'signed-in', apiKey: true }
    // Card #236: a sign-in that has run out (the CLI still says loggedIn; replies fail).
    : claudeCodePin === 'expired' ? { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-11-16T08:29:49.037Z', expired: true }
    : { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-11-23T08:29:49.037Z' };
  // `?signIn=waiting` pins a started sign-in on "finish in your browser"; unpinned it
  // finishes after 2.5 s, like the ChatGPT and OpenRouter fakes above.
  const signInPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('signIn') : null;
  let claudeSignInTimer: ReturnType<typeof setTimeout> | null = null;
  // WHY `?signIn=failed` (overnight bug hunt, 2026-12-10): pictures the "Signing in failed." card that main
  // reports when Claude Code's login process exits early — same words as main's SIGN_IN_ENDED_MESSAGE.
  let claudeSignInFailed: string | null = null;
  const claudeCode = { status: async () => (claudeSignInFailed ? { ...claudeCodeStatus, signInFailed: claudeSignInFailed } : claudeCodeStatus),
    // Card #236 (MOCK_ONLY): the first-launch browser sign-in, offered again from the chat and Settings.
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
    // First-run local models (F-5): a short wait, then installed but signed out —
    // what a real install leaves behind before the Claude sign-in.
    install: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      claudeCodeStatus = { state: 'signed-out' };
      return true;
    },
  };
  // Antigravity's Google sign-in: `?antigravity=signed-out|not-installed|unknown` pins the card; `?signIn=waiting|failed` works as for Claude Code.
  const agyPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('antigravity') : null;
  // `?agyInstallHere=0` = a system Google ships no installer for, where YouCoded links Google's install page instead of installing it.
  const agyInstallHere = typeof location === 'undefined' || new URLSearchParams(location.search).get('agyInstallHere') !== '0';
  const agyAccount: { status: AgyAccountStatus } = { status: { state: agyPin === 'signed-out' || agyPin === 'not-installed' || agyPin === 'unknown' ? agyPin : 'signed-in', ...(agyInstallHere ? { installHere: true as const } : {}) } };
  let agyTimer: ReturnType<typeof setTimeout> | null = null;
  // YouCoded's plugin inside Antigravity: there by default; `?agyPlugin=removed|waiting` pins "removed" and "comes with the first chat".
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
    // Google's installer, faked: `?agyInstall=fail` answers with the installer's own words, as main does.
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
  // Card #236 (MOCK_ONLY): the app's own connection check. `?online=0` = offline.
  const network = {
    check: async () => ({ online: typeof location === 'undefined' || new URLSearchParams(location.search).get('online') !== '0' }),
  };
  // Web search backends: two rows, neither keyed, as a fresh install has them.
  // `test` accepts any key so the Save path can be walked; `setKey`/`removeKey`
  // flip the row like the real store does.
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
