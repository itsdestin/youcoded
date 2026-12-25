// @vitest-environment jsdom
// The AccountProvider context. Signed in, it runs a 15-minute revalidation interval, so advance timers by a
// bounded amount (runAllTimersAsync hits the loop limit). pollIntervalMs is 10ms.

import { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import {
  AccountProvider,
  signInFailureText,
  useAccount,
} from "../src/renderer/state/account-context";

// Bounded advance — flushes the poll loop's 10ms timer + pending microtasks
// without ever reaching the 15-minute revalidation interval.
const STEP_MS = 60;
async function settle(ms = STEP_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// Simple probe component that renders current auth state
function Probe() {
  const { signedIn, startSignIn, signInError, user } = useAccount();
  return (
    <div>
      <span data-testid="state">{signedIn ? "in" : "out"}</span>
      <span data-testid="error">{signInError ? signInFailureText(signInError) : ""}</span>
      <span data-testid="user">{user?.login ?? ""}</span>
      <button data-testid="go" onClick={() => void startSignIn()}>
        go
      </button>
    </div>
  );
}

// Helper — build a fresh mock and assign to globalThis.window.claude
function makeMock() {
  return {
    account: {
      // start() returns ApiResult<AuthStartResponse>
      start: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          device_code: "d",
          user_code: "U",
          auth_url: "http://a",
          expires_in: 900,
        },
      }),
      // poll() returns ApiResult<AuthPollResponse>
      // First call → pending; second call → complete
      poll: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, value: { status: "pending" } })
        .mockResolvedValueOnce({
          ok: true,
          value: { status: "complete", token: "TOK" },
        }),
      // Plain returns (NOT wrapped in ApiResult):
      signedIn: vi
        .fn()
        .mockResolvedValueOnce(false) // initial refresh on mount
        .mockResolvedValue(true),     // after sign-in completes
      user: vi
        .fn()
        .mockResolvedValueOnce(null)  // initial refresh on mount
        .mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
      // account:refresh — force /auth/me; returns the fresh user or null.
      refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
      signOut: vi.fn().mockResolvedValue(undefined),
      // Account-mutation methods: ApiResult-shaped returns.
      updateProfile: vi.fn().mockResolvedValue({ ok: true }),
      setHandle: vi.fn().mockResolvedValue({ ok: true }),
      deleteAccount: vi.fn().mockResolvedValue({ ok: true }),
    },
  };
}

// Probe that exposes the three account-mutation actions plus current state, so
// tests can drive updateProfile / setHandle / deleteAccount and observe the
// resulting state + surfaced error message.
function ActionsProbe() {
  const { signedIn, user, updateProfile, setHandle, deleteAccount } =
    useAccount();
  const [err, setErr] = useState("");
  return (
    <div>
      <span data-testid="state">{signedIn ? "in" : "out"}</span>
      <span data-testid="user">{user?.login ?? ""}</span>
      <span data-testid="handle">{user?.handle ?? ""}</span>
      <span data-testid="err">{err}</span>
      <button data-testid="upd" onClick={() => void updateProfile("X").catch((e) => setErr(e.message))}>
        upd
      </button>
      <button data-testid="seth" onClick={() => void setHandle("newhandle").catch((e) => setErr(e.message))}>
        seth
      </button>
      <button data-testid="del" onClick={() => void deleteAccount().catch((e) => setErr(e.message))}>
        del
      </button>
    </div>
  );
}

// Probe exposing signInError + the sign-in trigger (Part 4a).
function SignInErrorProbe() {
  const { signInError, signInPending, startSignIn } = useAccount();
  return (
    <div>
      <span data-testid="signin-error">{signInError ?? ""}</span>
      <span data-testid="pending">{signInPending ? "pending" : "idle"}</span>
      <button data-testid="go" onClick={() => void startSignIn()}>go</button>
    </div>
  );
}

function CancelProbe() {
  const { signInPending, signInError, startSignIn, cancelSignIn } = useAccount();
  return (
    <div>
      <span data-testid="pending">{signInPending ? "pending" : "idle"}</span>
      <span data-testid="signin-error">{signInError ?? ""}</span>
      <button data-testid="go" onClick={() => void startSignIn()}>go</button>
      <button data-testid="cancel" onClick={cancelSignIn}>cancel</button>
    </div>
  );
}

// Probe exposing state + both startSignIn and signOut (Part 4b — epoch guard).
function EpochProbe() {
  const { signedIn, user, startSignIn, signOut } = useAccount();
  return (
    <div>
      <span data-testid="state">{signedIn ? "in" : "out"}</span>
      <span data-testid="user">{user?.login ?? ""}</span>
      <button data-testid="go" onClick={() => void startSignIn()}>go</button>
      <button data-testid="so" onClick={() => void signOut()}>so</button>
    </div>
  );
}

// Probe exposing the refresh() action + state (Part 4c) plus signOut (epoch
// guard on refresh — a refresh resolving after signOut must not resurrect state).
function RefreshProbe() {
  const { signedIn, user, refresh, signOut } = useAccount();
  return (
    <div>
      <span data-testid="state">{signedIn ? "in" : "out"}</span>
      <span data-testid="user">{user?.login ?? ""}</span>
      <button data-testid="refresh" onClick={() => void refresh()}>refresh</button>
      <button data-testid="so" onClick={() => void signOut()}>so</button>
    </div>
  );
}

describe("AccountProvider", () => {
  beforeEach(() => {
    // Fake timers so setTimeout in the poll loop resolves instantly
    vi.useFakeTimers();
    // Assign a fresh mock before each test
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.claude = makeMock();
  });

  afterEach(() => {
    // Clean up the rendered tree between tests (prevents element duplication)
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a waiting sign-in can be cancelled and started again, and the old one cannot end the new one", async () => {
    const claude = (globalThis as any).window.claude;
    const answers: Array<(v: unknown) => void> = [];
    claude.account.poll = vi.fn(() => new Promise((resolve) => { answers.push(resolve); }));
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <CancelProbe />
      </AccountProvider>
    );
    await settle();
    const press = async (id: string) => act(async () => { getByTestId(id).click(); await vi.advanceTimersByTimeAsync(STEP_MS); });

    await press("go");
    expect(getByTestId("pending").textContent).toBe("pending");
    await press("cancel");
    expect(getByTestId("pending").textContent).toBe("idle");

    await press("go");
    expect(claude.account.start).toHaveBeenCalledTimes(2);
    // The cancelled attempt's last poll answers now: it must change nothing.
    await act(async () => { answers[0]({ ok: false, message: "gone" }); await vi.advanceTimersByTimeAsync(STEP_MS); });
    expect(getByTestId("pending").textContent).toBe("pending");
    expect(getByTestId("signin-error").textContent).toBe("");
  });

  it("starts as signed-out", async () => {
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <Probe />
      </AccountProvider>
    );

    // Let the initial reloadFromStore() promises resolve (signedIn + user calls)
    await settle();

    // After initial refresh, signedIn() returned false → state should be "out"
    expect(getByTestId("state").textContent).toBe("out");
  });

  it("transitions to signed-in after sign-in flow completes", async () => {
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <Probe />
      </AccountProvider>
    );

    // Wait for initial mount refresh to complete
    await settle();

    // Confirm starts out
    expect(getByTestId("state").textContent).toBe("out");

    // Click the sign-in button — starts the device-code flow. A single bounded
    // advance covers start() → poll#1 pending → 10ms sleep → poll#2 complete →
    // reloadFromStore.
    await act(async () => {
      getByTestId("go").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    // After "complete", reloadFromStore() called signedIn() → true and user() → user obj
    expect(getByTestId("state").textContent).toBe("in");
    expect(getByTestId("user").textContent).toBe("u");
  });

  // ── Account-mutation actions ────────────────────────────────────────────────

  it("updateProfile throws with the server message when !res.ok", async () => {
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        user: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        updateProfile: vi.fn().mockResolvedValue({ ok: false, message: "name too long" }),
        setHandle: vi.fn(),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <ActionsProbe />
      </AccountProvider>
    );
    await settle();

    await act(async () => {
      getByTestId("upd").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    // The context rethrows new Error(res.message); the probe surfaces it.
    expect(getByTestId("err").textContent).toBe("name too long");
  });

  it("setHandle success refreshes user so the new handle renders", async () => {
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        // Mount → handle null; after setHandle refresh → handle "newhandle".
        user: vi
          .fn()
          .mockResolvedValueOnce({ id: "github:1", login: "u", avatar_url: "http://a", handle: null })
          .mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a", handle: "newhandle" }),
        refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a", handle: "newhandle" }),
        updateProfile: vi.fn(),
        setHandle: vi.fn().mockResolvedValue({ ok: true }),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <ActionsProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("handle").textContent).toBe("");

    await act(async () => {
      getByTestId("seth").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    // reloadFromStore() re-read user() → new handle now rendered.
    expect(getByTestId("handle").textContent).toBe("newhandle");
  });

  it("deleteAccount success clears signedIn + user", async () => {
    const phone = vi.fn(); (window as any).YouCodedHost = { invoke: phone };
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        user: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn().mockResolvedValue({ ok: true }),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <ActionsProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("state").textContent).toBe("in");

    await act(async () => {
      getByTestId("del").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    expect(getByTestId("state").textContent).toBe("out");
    expect(getByTestId("user").textContent).toBe("");
    const forgot = phone.mock.calls.some((c) => c.includes('android:forget-last-chat'));
    delete (window as any).YouCodedHost;
    expect(forgot).toBe(true);
  });

  it("setHandle 401 clears the session — context flips signed-out AND surfaces the error", async () => {
    // An expired token leaves the client "signed in" while every call 401s; main clears the session on 401,
    // so after the reload the UI must flip signed out and still show the error.
    (globalThis as any).window.claude = {
      account: {
        // Mount → signed in; post-401 reload → signed out (main cleared it).
        signedIn: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
        user: vi
          .fn()
          .mockResolvedValueOnce({ id: "github:1", login: "u", avatar_url: "http://a" })
          .mockResolvedValue(null),
        refresh: vi.fn().mockResolvedValue(null),
        updateProfile: vi.fn(),
        setHandle: vi.fn().mockResolvedValue({ ok: false, status: 401, message: "invalid token" }),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <ActionsProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("state").textContent).toBe("in");

    await act(async () => {
      getByTestId("seth").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    // The error still surfaces to the caller (the popup shows it)...
    expect(getByTestId("err").textContent).toBe("invalid token");
    // ...and the app has flipped to signed-out so sign-in prompts return.
    expect(getByTestId("state").textContent).toBe("out");
    expect(getByTestId("user").textContent).toBe("");
  });

  it("deleteAccount failure throws and leaves state unchanged", async () => {
    const phone = vi.fn(); (window as any).YouCodedHost = { invoke: phone };
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        user: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn().mockResolvedValue({ ok: false, message: "server error" }),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <ActionsProbe />
      </AccountProvider>
    );
    await settle();

    await act(async () => {
      getByTestId("del").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    // Error surfaced; signed-in state untouched (no optimistic clear on failure).
    expect(getByTestId("err").textContent).toBe("server error");
    expect(getByTestId("state").textContent).toBe("in");
    expect(getByTestId("user").textContent).toBe("u");
    const forgot = phone.mock.calls.some((c) => c.includes('android:forget-last-chat'));
    delete (window as any).YouCodedHost;
    expect(forgot).toBe(false);
  });

  // ── signInError, epoch cancellation, refresh() ──────────────────────────────

  it("startSignIn failure sets signInError; a retry clears it (knowledge-debt #6)", async () => {
    (globalThis as any).window.claude = {
      account: {
        // First attempt: start() fails. Retry: start() ok → poll completes.
        start: vi
          .fn()
          .mockResolvedValueOnce({ ok: false, message: "auth server down" })
          .mockResolvedValueOnce({ ok: true, value: { device_code: "d", user_code: "U", auth_url: "http://a", expires_in: 900 } }),
        poll: vi.fn().mockResolvedValue({ ok: true, value: { status: "complete", token: "TOK" } }),
        signedIn: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
        user: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        signOut: vi.fn().mockResolvedValue(undefined),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <SignInErrorProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("signin-error").textContent).toBe("");

    // First attempt fails — signInError carries the mapped message.
    await act(async () => {
      getByTestId("go").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });
    // One sentence the screens can put " Try again." after: no internal step name, no doubled full stop.
    expect(getByTestId("signin-error").textContent).toBe("Sign-in failed: auth server down.");
    expect(getByTestId("pending").textContent).toBe("idle");

    // Retry succeeds — startSignIn clears signInError at entry and it stays clear.
    await act(async () => {
      getByTestId("go").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });
    expect(getByTestId("signin-error").textContent).toBe("");
  });

  it("a sign-in poll completing after signOut does NOT resurrect the session (knowledge-debt #5)", async () => {
    const poll = vi
      .fn()
      // poll#1 → pending (loop then sleeps pollIntervalMs); poll#2 (never reached
      // because the epoch guard aborts after signOut) → complete.
      .mockResolvedValueOnce({ ok: true, value: { status: "pending" } })
      .mockResolvedValueOnce({ ok: true, value: { status: "complete", token: "TOK" } });
    (globalThis as any).window.claude = {
      account: {
        start: vi.fn().mockResolvedValue({ ok: true, value: { device_code: "d", user_code: "U", auth_url: "http://a", expires_in: 900 } }),
        poll,
        // Mount → false. Any LATER reload (the resurrection we must prevent) → true.
        signedIn: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
        user: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        refresh: vi.fn().mockResolvedValue(null),
        signOut: vi.fn().mockResolvedValue(undefined),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <EpochProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("state").textContent).toBe("out");

    // Start sign-in; advance only 9ms (< the 10ms poll sleep) so poll#1 has
    // resolved (pending) and the loop is parked in its setTimeout, NOT yet firing poll#2.
    await act(async () => {
      getByTestId("go").click();
      await vi.advanceTimersByTimeAsync(9);
    });
    expect(poll).toHaveBeenCalledTimes(1);

    // Sign out mid-flight — bumps the epoch, flips state to signed-out.
    await act(async () => {
      getByTestId("so").click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getByTestId("state").textContent).toBe("out");

    // Fire the parked 10ms sleep: the loop resumes, sees the epoch changed, and
    // returns WITHOUT calling poll#2 or reloadFromStore. State stays signed-out.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(poll).toHaveBeenCalledTimes(1); // poll#2 (complete) never reached
    expect(getByTestId("state").textContent).toBe("out");
    expect(getByTestId("user").textContent).toBe("");
  });

  it("refresh() applies a changed user (knowledge-debt #8)", async () => {
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        user: vi.fn().mockResolvedValue({ id: "github:1", login: "old", avatar_url: "http://a" }),
        // Forced /auth/me reveals a rename made on another device.
        refresh: vi.fn().mockResolvedValue({ id: "github:1", login: "new", avatar_url: "http://a" }),
        signOut: vi.fn(),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <RefreshProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("user").textContent).toBe("old");

    await act(async () => {
      getByTestId("refresh").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    expect(getByTestId("state").textContent).toBe("in");
    expect(getByTestId("user").textContent).toBe("new");
  });

  it("refresh() returning null signs the UI out (401 auto-sign-out propagates)", async () => {
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        user: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        // Main cleared the session on a 401 → refresh returns null.
        refresh: vi.fn().mockResolvedValue(null),
        signOut: vi.fn(),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <RefreshProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("state").textContent).toBe("in");

    await act(async () => {
      getByTestId("refresh").click();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    });

    expect(getByTestId("state").textContent).toBe("out");
    expect(getByTestId("user").textContent).toBe("");
  });

  it("a refresh() resolving after signOut does NOT resurrect the signed-in UI (epoch guard)", async () => {
    // Regression: refresh() runs on every focus/15-min tick. A signOut landing
    // while the main process's /auth/me is in flight must not flip the UI back
    // to signed-in when the refresh resolves OK with a user.
    (globalThis as any).window.claude = {
      account: {
        signedIn: vi.fn().mockResolvedValue(true),
        user: vi.fn().mockResolvedValue({ id: "github:1", login: "u", avatar_url: "http://a" }),
        // Slow refresh: resolves WITH A USER only after 50ms (fake-timer time),
        // giving the test a window to sign out while it's in flight.
        refresh: vi.fn(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ id: "github:1", login: "u", avatar_url: "http://a" }), 50),
            ),
        ),
        signOut: vi.fn().mockResolvedValue(undefined),
        updateProfile: vi.fn(),
        setHandle: vi.fn(),
        deleteAccount: vi.fn(),
      },
    };
    const { getByTestId } = render(
      <AccountProvider pollIntervalMs={10}>
        <RefreshProbe />
      </AccountProvider>
    );
    await settle();
    expect(getByTestId("state").textContent).toBe("in");

    // Start a refresh (parked in its 50ms timeout), then sign out before it resolves.
    await act(async () => {
      getByTestId("refresh").click();
      await vi.advanceTimersByTimeAsync(10);
    });
    await act(async () => {
      getByTestId("so").click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getByTestId("state").textContent).toBe("out");

    // Let the in-flight refresh resolve with a user — the epoch guard must
    // discard it; state stays signed-out.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getByTestId("state").textContent).toBe("out");
    expect(getByTestId("user").textContent).toBe("");
  });
});

// The "signed out by itself" notice: main sends a presence event of type "session-lost".
describe("AccountProvider — signed out by the app", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  function mountWith(openExternal: boolean) {
    let push: (ev: { type: string }) => void = () => {};
    const mock = makeMock();
    mock.account.signedIn = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    mock.account.user = vi.fn().mockResolvedValueOnce({ id: "github:1", login: "u", avatar_url: "a" }).mockResolvedValue(null);
    (globalThis.window as any).claude = {
      ...mock,
      capabilities: { openExternal },
      social: { onPresenceEvent: (cb: typeof push) => { push = cb; return () => {}; } },
    };
    const notices: Array<{ message: string; action?: { label: string; onClick: () => void } }> = [];
    const onNotice = (e: Event) => notices.push((e as CustomEvent).detail);
    window.addEventListener("youcoded:notice", onNotice);
    const view = render(<AccountProvider pollIntervalMs={10}><Probe /></AccountProvider>);
    return { push: (ev: { type: string }) => push(ev), notices, mock, view, off: () => window.removeEventListener("youcoded:notice", onNotice) };
  }

  it("flips to signed-out and raises one notice whose button starts sign-in again", async () => {
    const t = mountWith(true);
    await settle();
    expect(t.view.getByTestId("state").textContent).toBe("in");
    await act(async () => { t.push({ type: "session-lost" }); });
    await settle();
    expect(t.view.getByTestId("state").textContent).toBe("out");
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0].message).toBe("You were signed out of your YouCoded account. Friends see you as offline until you sign in again.");
    expect(t.notices[0].action?.label).toBe("Sign in again");
    await act(async () => { t.notices[0].action!.onClick(); });
    await settle();
    expect(t.mock.account.start).toHaveBeenCalledTimes(1);
    t.off();
  });

  it("ignores other presence events", async () => {
    const t = mountWith(true);
    await settle();
    await act(async () => { t.push({ type: "connected" }); });
    expect(t.notices).toHaveLength(0);
    t.off();
  });

  it("gives a phone browser (which cannot sign in) no notice", async () => {
    const t = mountWith(false);
    await settle();
    await act(async () => { t.push({ type: "session-lost" }); });
    await settle();
    expect(t.notices).toHaveLength(0);
    t.off();
  });
});

describe("signing in from a paired screen", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("says to sign in on the computer, and keeps a real failure's own words", async () => {
    const mock = makeMock();
    mock.account.start.mockRejectedValueOnce(new Error("remote-unsupported: account:start")).mockRejectedValueOnce(new Error("offline"));
    (window as any).claude = mock;
    const { getByTestId } = render(<AccountProvider pollIntervalMs={10}><Probe /></AccountProvider>);
    await settle();
    await act(async () => { getByTestId("go").click(); });
    await settle();
    expect(getByTestId("error").textContent).toBe("To sign in, open YouCoded on your computer.");
    await act(async () => { getByTestId("go").click(); });
    await settle();
    expect(getByTestId("error").textContent).toBe("Sign-in failed: offline. Try again.");
  });
});
