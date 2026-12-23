// One "Sign in again" flow per provider, shared by every surface offering it (chat card,
// Settings row, error card), so none opens a second browser tab or stays "expired".
// The connection check (main's `network.check`, never a guess from an error message) comes
// first: offline, the browser page never loads and the sign-in would just time out.
import { useSyncExternalStore } from 'react';

export type SignInProvider = 'claude' | 'chatgpt' | 'openrouter' | 'antigravity';

export type SignInPhase =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'waiting' }
  /** The browser was never opened. */
  | { phase: 'offline' }
  /** `message` is the backend's sentence. */
  | { phase: 'failed'; message: string }
  | { phase: 'signed-in' };

const IDLE: SignInPhase = { phase: 'idle' };
const phases = new Map<SignInProvider, SignInPhase>();
const attempts = new Map<SignInProvider, number>();
const listeners = new Set<() => void>();
const released = new Set<SignInProvider>();

function set(provider: SignInProvider, next: SignInPhase) {
  if (next.phase !== 'idle') released.delete(provider);
  phases.set(provider, next);
  for (const l of listeners) l();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** The snapshot keeps its identity until the store changes. */
export function useSignInPhase(provider: SignInProvider): SignInPhase {
  return useSyncExternalStore(subscribe, () => phases.get(provider) ?? IDLE, () => IDLE);
}

/** Stop showing an open sign-in as waiting, without ending it: the browser can still finish it, and the
 *  button offers it again (main reopens the same round). */
export function releaseSignIn(provider: SignInProvider): void {
  released.add(provider);
  set(provider, IDLE);
}

export function useSignInReleased(provider: SignInProvider): boolean {
  return useSyncExternalStore(subscribe, () => released.has(provider), () => false);
}

/** Forget a finished outcome when a fresh expiry appears, or the old "successful" card
 *  draws with no button. An open sign-in is never reset. */
export function resetSignIn(provider: SignInProvider): void {
  const p = phases.get(provider)?.phase;
  if (p === 'signed-in' || p === 'failed' || p === 'offline') set(provider, IDLE);
}

/** A card opened again starts clean: an old offline or failed notice goes, a success the chat shows stays. */
export function forgetSignInTrouble(provider: SignInProvider): void {
  if (phases.get(provider)?.phase !== 'signed-in') resetSignIn(provider);
}

/** The provider was fixed another way (a pasted key): the chat's card stops saying it is broken. */
export function markSignedIn(provider: SignInProvider): void {
  set(provider, { phase: 'signed-in' });
}

/** Sign in and report how it ended, joining one already open. */
export async function signInAndWait(provider: SignInProvider): Promise<SignInPhase> {
  void startSignIn(provider);
  const now = () => phases.get(provider) ?? IDLE;
  const open = () => now().phase === 'checking' || now().phase === 'waiting';
  if (open()) await new Promise<void>((resolve) => { const stop = subscribe(() => { if (!open()) { stop(); resolve(); } }); });
  return now();
}

/** Resolves when the browser sign-in ends. */
export async function startSignIn(provider: SignInProvider): Promise<void> {
  const current = phases.get(provider)?.phase;
  if (current === 'checking' || current === 'waiting') return; // one browser tab, whichever button was pressed
  set(provider, { phase: 'checking' });
  // Cancel during the connection check leaves it in flight: each attempt stops if superseded.
  const attempt = (attempts.get(provider) ?? 0) + 1;
  attempts.set(provider, attempt);
  const stale = () => attempts.get(provider) !== attempt || phases.get(provider)?.phase !== 'checking';
  const api = window.claude;
  try {
    const net = await api.network?.check?.();
    if (stale()) return;
    if (net && net.online === false) { set(provider, { phase: 'offline' }); return; }
  } catch { /* A check that itself failed proves nothing — go on and let the sign-in say what happened. */ }
  if (stale()) return;
  set(provider, { phase: 'waiting' });
  try {
    // true = browser opened; the outcome is read from status below.
    const opened = provider === 'claude' ? await api.claudeCode.signIn()
      : provider === 'chatgpt' ? await api.chatgpt.signIn()
      : provider === 'antigravity' ? await api.antigravity.signIn()
      : await api.openrouter.signIn();
    if (!opened) { set(provider, IDLE); return; }
  } catch (err) {
    // These throw a sentence written for the screen.
    set(provider, { phase: 'failed', message: err instanceof Error ? err.message : String(err) });
    return;
  }
  // Poll (no provider pushes), only while a sign-in is open, up to ChatGPT's 10 minutes.
  const started = Date.now();
  while (phases.get(provider)?.phase === 'waiting' && Date.now() - started < 10 * 60_000) {
    await new Promise((r) => setTimeout(r, 1500));
    if (phases.get(provider)?.phase !== 'waiting') return; // Cancel pressed meanwhile
    try {
      const outcome = await readOutcome(provider, api);
      if (outcome === 'done') { set(provider, { phase: 'signed-in' }); return; }
      if (outcome && typeof outcome === 'object') { set(provider, { phase: 'failed', message: outcome.failed }); return; }
    } catch { /* one unanswered status read is not a failed sign-in — ask again */ }
  }
  if (phases.get(provider)?.phase === 'waiting') set(provider, { phase: 'failed', message: 'The sign-in timed out.' });
}

/** 'done', a failure sentence, or null while still going. */
async function readOutcome(provider: SignInProvider, api: any): Promise<'done' | { failed: string } | null> {
  if (provider === 'claude') {
    // No `refresh`: main re-reads every 2 s already, and asking would run a second
    // `claude auth status` loop.
    const s = await api.claudeCode.status();
    // The login process ended with an error.
    if (typeof s?.signInFailed === 'string') return { failed: s.signInFailed };
    return s?.state === 'signed-in' && s.expired !== true ? 'done' : null;
  }
  if (provider === 'chatgpt') {
    const s = await api.chatgpt.status();
    if (s?.state === 'signed-in') return 'done';
    return typeof s?.signInFailed === 'string' ? { failed: s.signInFailed } : null;
  }
  if (provider === 'antigravity') {
    const s = await api.antigravity.status();
    if (s?.signingIn) return null;
    if (typeof s?.signInFailed === 'string') return { failed: s.signInFailed };
    // Main has no sign-in open and nobody is signed in: another window cancelled it.
    return s?.state === 'signed-in' ? 'done' : { failed: 'The sign-in was cancelled.' };
  }
  const s = await api.openrouter.status();
  if (s?.state === 'failed') return { failed: s.message ?? "OpenRouter didn't finish signing in." };
  if (s?.cancelled) return { failed: 'The sign-in was cancelled.' };
  return s?.state === 'idle' ? 'done' : null;
}

export function cancelSignIn(provider: SignInProvider): void {
  const api = window.claude;
  const cancel = provider === 'claude' ? api.claudeCode?.cancelSignIn
    : provider === 'chatgpt' ? api.chatgpt?.cancelSignIn
    : provider === 'antigravity' ? api.antigravity?.cancelSignIn : api.openrouter?.cancelSignIn;
  void Promise.resolve(cancel?.()).catch(() => {});
  released.delete(provider);
  set(provider, IDLE);
}
