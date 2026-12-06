// "Prove the person is at this device" (design 2.4 / 8: adding or removing a device needs THE DEVICE'S OWN unlock: fingerprint, face, PIN or password).
//
// ONE SEAM, decided in the main process: `presence.confirm(reason)` answers one of four words and nothing else.
//   'confirmed'      the operating system's own prompt was passed.
//   'refused'        the person cancelled or failed it. Nothing may happen.
//   'unavailable'    this device may well have a lock but we cannot ask it (no prompt program, no screen to show it on, an old phone).
//   'no-device-lock' the system says this device has no lock at all. ONLY then does the app's own "Confirm it is you" screen stand in (deck B-6).
// WHY a seam with one implementation per platform: the policy (unlock-gate.ts) never learns which system it runs on, and tests drive it with a fake so
// no real system prompt ever opens on a developer's screen.
// WHY nothing here can be "told yes" by the screen: the renderer only asks; this module asks the OS. It never takes an answer from a caller.
// HONEST STATUS (see the report): only the Linux route has been run on a computer, and even that only up to the point where a prompt would open.
// macOS, Windows and Android are written to the platforms' documented behaviour and are NOT proven here.
import { execFile } from 'child_process';
import { hasHost, hostCall } from '../headless/host-bridge';

export type PresenceResult = 'confirmed' | 'refused' | 'unavailable' | 'no-device-lock';
export interface Presence {
  confirm(reason: string): Promise<PresenceResult>;
}

/** How long the system prompt may stay open before we stop waiting and call it refused (nobody is there). */
const PROMPT_TIMEOUT_MS = 120_000;

/** What a child process did. A program that could not start at all is `missing`. */
export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; missing: boolean }
export type Run = (cmd: string, args: string[], o: { timeoutMs: number; env?: Record<string, string> }) => Promise<RunResult>;

/** The real child-process runner. WHY execFile (never a shell): the reason text and every argument go through as plain arguments, never parsed. */
const runProcess: Run = (cmd, args, o) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: o.timeoutMs, windowsHide: true, maxBuffer: 64 * 1024, env: { ...process.env, ...o.env } }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      if (!e) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false, missing: false });
      const missing = e.code === 'ENOENT';
      resolve({ code: typeof e.code === 'number' ? e.code : null, stdout: String(stdout), stderr: String(stderr), timedOut: !!e.killed && !missing, missing });
    });
  });

/** The pieces of Electron the Mac route needs (a narrow slice so tests can fake it). */
interface TouchIdLike {
  canPromptTouchID(): boolean;
  promptTouchID(reason: string): Promise<void>;
}

export interface PresenceDeps {
  platform?: NodeJS.Platform;
  /** True when this backend is the phone's (the Kotlin app is on the other end of the host socket). */
  onPhone?: () => boolean;
  /** Ask the phone app (host-bridge). */
  askPhone?: (reason: string) => Promise<unknown>;
  run?: Run;
  /** Electron's systemPreferences, loaded only on a Mac when needed. */
  touchId?: () => Promise<TouchIdLike | null>;
}

/** The app's own stand-in: says only that no device lock is known. Used where nothing else was chosen (tests of the old flow), never by the product. */
export const noLockPresence: Presence = { confirm: async () => 'no-device-lock' };

// ------------------------------------------------------------------ Android
// WHY the phone app decides: BiometricPrompt and KeyguardManager.isDeviceSecure live in Kotlin (DevicePresence.kt). The backend asks over the same
// host socket as keepAwake. A phone app too old to know the call throws "The phone has no 'presence'": that is 'unavailable', never a silent yes.
const PHONE_WORDS: ReadonlySet<string> = new Set(['confirmed', 'refused', 'unavailable', 'no-device-lock']);
async function phoneConfirm(ask: (reason: string) => Promise<unknown>, reason: string): Promise<PresenceResult> {
  try {
    const answer = await ask(reason);
    return typeof answer === 'string' && PHONE_WORDS.has(answer) ? (answer as PresenceResult) : 'unavailable';
  } catch {
    // WHY not silent: 'unavailable' is shown to the person as a named refusal ("could not ask this device"), so the cause is never hidden.
    return 'unavailable';
  }
}

// ------------------------------------------------------------------ macOS
// Touch ID (or Apple Watch) through Electron where the Mac has it. Otherwise the system's own administrator-password window, asked through
// `osascript ... with administrator privileges` running `true`: it needs no add-on, shows macOS's own password sheet, and runs nothing harmful.
// Cancel is osascript's error -128. A Mac whose account has no password at all cannot be told apart here, so it is not given 'no-device-lock'.
async function macConfirm(d: Required<Pick<PresenceDeps, 'run'>> & Pick<PresenceDeps, 'touchId'>, reason: string): Promise<PresenceResult> {
  const t = d.touchId ? await d.touchId() : null;
  if (t && t.canPromptTouchID()) {
    try { await t.promptTouchID(reason); return 'confirmed'; } catch { return 'refused'; } // Electron rejects on cancel or a failed finger
  }
  const r = await d.run('/usr/bin/osascript', ['-e', 'do shell script "/usr/bin/true" with administrator privileges'], { timeoutMs: PROMPT_TIMEOUT_MS });
  if (r.missing) return 'unavailable';
  if (r.timedOut) return 'refused';
  if (r.code === 0) return 'confirmed';
  return /-128|cancel/i.test(r.stderr) ? 'refused' : 'unavailable';
}

// ------------------------------------------------------------------ Windows
// Windows Hello (face, fingerprint or PIN) through the system's UserConsentVerifier, called from a short Windows PowerShell program (powershell.exe 5.1 can
// call this Windows API with no add-on). The reason travels in an environment variable, never in the program text. A person with only a password (no Hello
// set up) gets 'unavailable': the password route needs a native call we have not built (see the report).
const WIN_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'try {',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null=[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]',
  "$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'})[0]",
  'function Wait-Op($op,$type){$t=$asTask.MakeGenericMethod($type).Invoke($null,@($op));$t.Wait(-1)|Out-Null;$t.Result}',
  '$a=Wait-Op ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])',
  "if($a.ToString() -ne 'Available'){Write-Output ('unavailable:'+$a);exit 0}",
  '$r=Wait-Op ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($env:YC_REASON)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])',
  "Write-Output ('result:'+$r)",
  "} catch { Write-Output 'error' }",
].join('\n');

/** Map the program's last line. Exported for tests. */
export function windowsOutcome(stdout: string): PresenceResult {
  const line = stdout.trim().split(/\r?\n/).pop() ?? '';
  if (line === 'result:Verified') return 'confirmed';
  if (line === 'result:Canceled' || line === 'result:RetriesExhausted') return 'refused';
  return 'unavailable'; // not set up, disabled by policy, busy, no device, or anything unexpected: never a yes
}
async function windowsConfirm(run: Run, reason: string): Promise<PresenceResult> {
  const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64'); // -EncodedCommand: no quoting to get wrong
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeoutMs: PROMPT_TIMEOUT_MS, env: { YC_REASON: reason } });
  if (r.missing) return 'unavailable';
  if (r.timedOut) return 'refused';
  return windowsOutcome(r.stdout);
}

// ------------------------------------------------------------------ Linux
// `pkexec /usr/bin/true`: polkit's built-in "run a program as another user" action needs NO installed policy file, and the desktop's own authentication window
// opens. LIMITS (proved by reading the design's phase-0 notes, not by a run): it asks for an ADMINISTRATOR's password, and with no polkit agent in the
// session there is nothing to show it on. Exit 126 = the person cancelled or typed it wrong; anything else (no pkexec, no agent) = 'unavailable'.
async function linuxConfirm(run: Run): Promise<PresenceResult> {
  const r = await run('pkexec', ['/usr/bin/true'], { timeoutMs: PROMPT_TIMEOUT_MS });
  if (r.missing) return 'unavailable';
  if (r.timedOut) return 'refused';
  if (r.code === 0) return 'confirmed';
  if (r.code === 126 && !/no authentication agent/i.test(r.stderr)) return 'refused';
  return 'unavailable';
}

/** The platform's implementation, chosen at run time. */
export function systemPresence(deps: PresenceDeps = {}): Presence {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runProcess;
  const onPhone = deps.onPhone ?? hasHost;
  const askPhone = deps.askPhone ?? ((reason: string) => hostCall('presence', { reason }));
  return {
    confirm(reason: string): Promise<PresenceResult> {
      // WHY the phone is checked first: the phone's backend also reports platform 'linux'.
      if (onPhone()) return phoneConfirm(askPhone, reason);
      if (platform === 'darwin') return macConfirm({ run, touchId: deps.touchId ?? defaultTouchId }, reason);
      if (platform === 'win32') return windowsConfirm(run, reason);
      if (platform === 'linux') return linuxConfirm(run);
      return Promise.resolve('unavailable');
    },
  };
}

/** Electron's systemPreferences, loaded only when a Mac asks (the module is absent from the phone's backend and from tests). */
async function defaultTouchId(): Promise<TouchIdLike | null> {
  try {
    const { systemPreferences } = await import('electron');
    return systemPreferences as unknown as TouchIdLike;
  } catch {
    return null; // no Electron here: fall to the password window
  }
}
