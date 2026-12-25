// "Am I signed in to my YouCoded account?" React context over window.claude.account.
// The main process owns the token; it never crosses into the renderer.

import { forgetLastChat } from '../android-local-bridge';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MarketplaceUser } from "../../main/marketplace-auth-store";
import { useOnRemoteReconnect } from "../hooks/useOnRemoteReconnect";
import { getCapabilities, deviceNoun } from "../platform";
import { announceSessionLost } from "../utils/session-lost-notice";
import { plainMessage } from "../utils/ipc-error";
import { featureWorks } from "../feature-gate";

interface AccountCtx {
  signedIn: boolean;
  user: MarketplaceUser | null;
  signInPending: boolean;
  /** Why the last sign-in attempt failed, as a whole sentence (screens add what to do), else null. */
  signInError: string | null;
  /** Device-code sign-in. On failure sets `signInError` (never rejects). */
  startSignIn(): Promise<void>;
  /** Stops waiting for the browser, so sign-in can be started again. */
  cancelSignIn(): void;
  /** Forced /auth/me round-trip; a null result (session cleared server-side) signs the UI out. */
  refresh(): Promise<void>;
  signOut(): Promise<void>;
  /** Throws on failure. */
  updateProfile(displayName: string): Promise<void>;
  /** Throws with the server's message on 400/409. */
  setHandle(handle: string): Promise<void>;
  deleteAccount(): Promise<void>;
}

/** "Sign-in failed: <what the server said>." with no doubled full stop. */
function failedSentence(said?: string): string {
  const detail = plainMessage(said, "").replace(/[\s.]+$/, "");
  return detail ? `Sign-in failed: ${detail}.` : "Sign-in failed.";
}

const AccountContext = createContext<AccountCtx | null>(null);

const DEFAULT_POLL_INTERVAL_MS = 2000;
// Matches the typical GitHub device-code expiry
const POLL_TIMEOUT_MS = 15 * 60 * 1000;

const SIGN_IN_ON_COMPUTER = "To sign in, open YouCoded on your computer.";

/** The line under a Sign in button. A paired screen cannot try again, so that message stands alone. */
export function signInFailureText(error: string, again = "Try again."): string {
  return error === SIGN_IN_ON_COMPUTER ? error : `${error} ${again}`;
}

export function AccountProvider({
  children,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}: {
  children: React.ReactNode;
  /** Tests speed up the poll loop. */
  pollIntervalMs?: number;
}) {
  const [signedIn, setSignedIn] = useState(false);
  const [user, setUser] = useState<MarketplaceUser | null>(null);
  const [signInPending, setSignInPending] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);

  // The sign-in poll can run 15 minutes; stop IPC calls and setState after unmount.
  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  // signOut/deleteAccount bump this so an in-flight poll or refresh is discarded instead
  // of flipping the UI back to signed-in.
  const signInEpoch = useRef(0);

  // Which sign-in attempt owns `signInPending`: a cancelled one must not end its successor's.
  const signInAttempt = useRef(0);

  // Reads the main process's local store (no network). refresh() does the /auth/me round-trip.
  const reloadFromStore = useCallback(async () => {
    const isIn = await window.claude.account.signedIn();
    if (cancelledRef.current) return;
    const profile = await window.claude.account.user();
    if (cancelledRef.current) return;
    setSignedIn(isIn);
    setUser(profile);
  }, []);

  // A transient offline failure returns the cached profile (main swallows non-401
  // errors), so a network blip can't blank a signed-in UI.
  const refresh = useCallback(async () => {
    // A browser or paired phone may only read what the computer has stored; asking it to check again is refused.
    if (!featureWorks("account")) return reloadFromStore();
    // A signOut can land while /auth/me is in flight.
    const epoch = signInEpoch.current;
    const profile = await window.claude.account.refresh();
    if (cancelledRef.current || signInEpoch.current !== epoch) return;
    setSignedIn(!!profile);
    setUser(profile);
  }, [reloadFromStore]);

  useEffect(() => {
    void reloadFromStore();
  }, [reloadFromStore]);
  // A read lost while a remote client was away would leave "Sign in" up for a signed-in user.
  useOnRemoteReconnect(() => { reloadFromStore().catch(() => { /* next reconnect retries */ }); });

  // The app signs out by itself when the server stops recognising the sign-in ("session-lost",
  // never sent for a chosen sign-out): flip to signed-out and raise one notice. A phone
  // browser watching this computer can't sign in (owner-only calls), so it gets no notice.
  const startSignInRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const off = window.claude?.social?.onPresenceEvent?.((ev) => {
      if (ev.type !== "session-lost") return;
      signInEpoch.current += 1;
      void reloadFromStore().catch(() => { /* the next focus refresh corrects it */ });
      if (getCapabilities().openExternal) announceSessionLost(() => { void startSignInRef.current(); });
    });
    return () => { off?.(); };
  }, [reloadFromStore]);

  const startSignIn = useCallback(async () => {
    if (signInPending) return;
    setSignInPending(true);
    setSignInError(null);
    const epoch = signInEpoch.current;
    const attempt = ++signInAttempt.current;
    try {
      const startRes = await window.claude.account.start();
      if (cancelledRef.current || signInEpoch.current !== epoch) return;
      if (!startRes.ok) {
        throw new Error(failedSentence(startRes.message));
      }
      const { device_code } = startRes.value;

      const deadline = Date.now() + POLL_TIMEOUT_MS;

      while (true) {
        if (cancelledRef.current || signInEpoch.current !== epoch) return;
        if (Date.now() > deadline) {
          throw new Error(`Sign-in didn't finish. Finish signing in with your web browser on this ${deviceNoun()}.`);
        }

        const pollRes = await window.claude.account.poll(device_code);
        if (cancelledRef.current || signInEpoch.current !== epoch) return;

        if (!pollRes.ok) {
          throw new Error(failedSentence(pollRes.message));
        }
        const pollData = pollRes.value;

        if (pollData.status === "complete") {
          await reloadFromStore();
          return;
        }

        await new Promise((r) => setTimeout(r, pollIntervalMs));
        if (cancelledRef.current || signInEpoch.current !== epoch) return;
      }
    } catch (err) {
      // Callers `void startSignIn()`, so surface the failure through context.
      if (!cancelledRef.current && signInEpoch.current === epoch) {
        const message = err instanceof Error ? err.message : "";
        // A paired screen is refused: signing in belongs to the computer that holds the account.
        setSignInError(message.startsWith("remote-unsupported") ? SIGN_IN_ON_COMPUTER
          : message.startsWith("Sign-in ") ? message : failedSentence(message));
      }
    } finally {
      if (signInAttempt.current === attempt) setSignInPending(false);
    }
  }, [signInPending, pollIntervalMs, reloadFromStore]);

  // Nothing to tell the main process: the next start closes the previous listener.
  const cancelSignIn = useCallback(() => {
    signInEpoch.current += 1;
    signInAttempt.current += 1;
    setSignInPending(false);
  }, []);

  // Optimistic on purpose: local state clears even if the IPC call rejects, and the
  // rejection is swallowed (the button voids this). Stuck "signed in" is the worse outcome.
  const signOut = useCallback(async () => {
    // Bump first so an in-flight sign-in poll can't flip back to signed-in.
    signInEpoch.current += 1;
    try {
      forgetLastChat(true);
      await window.claude.account.signOut();
    } catch (err) {
      console.warn("account.signOut() failed; clearing local state anyway", err);
    }
    setSignedIn(false);
    setUser(null);
  }, []);

  // Unlike signOut, failures reach the caller (Settings shows them inline).
  const updateProfile = useCallback(async (displayName: string) => {
    const res = await window.claude.account.updateProfile(displayName);
    if (!res.ok) {
      // A 401 makes main clear the session: re-read so the UI flips to signed-out before throwing.
      await reloadFromStore();
      throw new Error(res.message ?? "couldn't update name");
    }
    await reloadFromStore();
  }, [reloadFromStore]);

  const setHandle = useCallback(async (handle: string) => {
    const res = await window.claude.account.setHandle(handle);
    if (!res.ok) {
      // As in updateProfile: a 401 must not leave the handle prompt stuck on "invalid token".
      await reloadFromStore();
      throw new Error(res.message ?? "couldn't set handle");
    }
    await reloadFromStore();
  }, [reloadFromStore]);

  const deleteAccount = useCallback(async () => {
    signInEpoch.current += 1;
    const res = await window.claude.account.deleteAccount();
    if (!res.ok) {
      // Same 401 case as updateProfile.
      await reloadFromStore();
      throw new Error(res.message ?? "couldn't delete account");
    }
    forgetLastChat(true);
    setSignedIn(false);
    setUser(null);
  }, [reloadFromStore]);

  // Re-fetch on focus (at most once a minute) and every 15 minutes, so changes made on
  // another device arrive without signing out and in.
  useEffect(() => {
    if (!signedIn) return;
    let last = 0;
    const doRefresh = async () => {
      if (Date.now() - last < 60_000) return;
      last = Date.now();
      try { await refresh(); } catch { /* offline is fine; next focus retries */ }
    };
    const onFocus = () => { void doRefresh(); };
    window.addEventListener("focus", onFocus);
    const timer = setInterval(() => { void doRefresh(); }, 15 * 60_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [signedIn, refresh]);

  startSignInRef.current = startSignIn;

  const value = useMemo<AccountCtx>(
    () => ({ signedIn, user, signInPending, signInError, startSignIn, cancelSignIn, refresh, signOut, updateProfile, setHandle, deleteAccount }),
    [signedIn, user, signInPending, signInError, startSignIn, cancelSignIn, refresh, signOut, updateProfile, setHandle, deleteAccount],
  );

  return (
    <AccountContext.Provider value={value}>
      {children}
    </AccountContext.Provider>
  );
}

export function useAccount(): AccountCtx {
  const ctx = useContext(AccountContext);
  if (!ctx) {
    throw new Error(
      "useAccount must be used inside <AccountProvider>"
    );
  }
  return ctx;
}
