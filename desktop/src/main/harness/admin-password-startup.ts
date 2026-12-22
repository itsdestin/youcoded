// App-start wiring for the admin password card: one AskpassServer (Linux only),
// decides AdminCapability, attaches the service only when the card can appear.
// It must ALWAYS settle the capability, even on failure: session creation awaits it.
import { log } from '../logger';
import { AskpassServer } from './askpass/askpass-server';
import { settleAdminCapability, detectAdminCapability } from './admin-capability';
import { forgetOnQuit } from './askpass/admin-forget';
import type { NativeSessionHost } from './native-session-host';

type AskpassPaths = { helperScriptRealpath: string; wrapperRealpath: string };

/** Fire-and-forget; returns the quit-time teardown. */
export function startAdminPassword(
  nativeHost: NativeSessionHost,
  // Passed in to avoid an import cycle with ipc-handlers.ts.
  resolveAskpassPaths: () => Promise<AskpassPaths | null>,
  // Re-creates a deleted socket file as each session starts (socket-repair.ts).
  onSessionCreated?: (cb: () => void) => void,
): () => void {
  let askpassServer: AskpassServer | null = null;
  if (process.platform === 'linux') {
    void (async () => {
      const paths = await resolveAskpassPaths();
      if (!paths) {
        log('WARN', 'AdminPassword', 'askpass.cjs/youcoded-askpass not found — sudo commands will fail exactly as before this feature existed');
        settleAdminCapability('no-password-only');
        return;
      }
      // Only `wrapperRealpath` (youcoded-askpass) may become SUDO_ASKPASS;
      // `helperScriptRealpath` (askpass.cjs) is only the verifier's argv[1] check.
      askpassServer = new AskpassServer({
        execPath: process.execPath,
        helperScriptRealpath: paths.helperScriptRealpath,
        runningCalls: nativeHost.runningCallsForAskpass(),
      });
      await askpassServer.start();
      const server = askpassServer;
      onSessionCreated?.(() => { void server.ensureListening(); });
      // The probe gets this self-test's result.
      const capability = await detectAdminCapability({ askpassSelfTestPassed: askpassServer.available });
      if (capability === 'card') nativeHost.attachAdminPassword(askpassServer, paths.wrapperRealpath);
      settleAdminCapability(capability);
    })().catch((err: unknown) => {
      log('WARN', 'AdminPassword', 'startup failed — the password card is off this run', { error: err instanceof Error ? err.message : String(err) });
      settleAdminCapability('no-password-only');
    });
  } else {
    // macOS/Windows: no server.
    void detectAdminCapability({ askpassSelfTestPassed: false })
      .then(settleAdminCapability, () => settleAdminCapability('no-password-only'));
  }
  return () => {
    // Quit: stop() refuses every pending ask and removes the socket, then `sudo -K`.
    void askpassServer?.stop().catch(() => {});
    forgetOnQuit(nativeHost.runningCallsForAskpass());
  };
}
