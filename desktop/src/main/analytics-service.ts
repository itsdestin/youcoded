// Sends one /app/heartbeat per UTC day, plus one-time setup milestones and one opt-out notice.
// Once per day is promised in AboutPopup.tsx: sending more often changes that copy (a product
// decision). Privacy: the raw machine_id never leaves the device.
import { hostOs } from './headless/host-bridge';
import { app } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID, createHmac } from "node:crypto";
import { machineIdSync } from "node-machine-id";
import { ANALYTICS_SALT } from "./analytics-salt";
import { OFFICIAL_BUILD } from "./official-build";
import { log } from "./logger";
import { atomicWriteSync } from "./atomic-write";
import { parseStoreText } from "./store-file";

// WHY own domain, not workers.dev: see renderer/state/marketplace-api-client.ts.
const API_BASE = "https://api.youcoded.ai";
const ANALYTICS_FILE = path.join(os.homedir(), ".claude", "youcoded-analytics.json");
// A marker file, so setup scripts can create it with one command. Team devices still
// check in, marked, and the owner dashboard can leave them out.
export const TEAM_DEVICE_FILE = path.join(os.homedir(), ".claude", "youcoded-team-device");

export type AnalyticsPlatform = "desktop" | "android";
export type Milestone = "first_open" | "setup_signin" | `setup_chose_${string}` | "setup_done" | "setup_ready" | "first_message" | `setup_failed_${string}`;

interface AnalyticsState {
  /** Never written: the file could not be read, so it must not be replaced. */
  unreadable?: boolean;
  optIn: boolean;
  lastPingedDate: string;       // YYYY-MM-DD UTC, or "" when never pinged
  fallbackDeviceId?: string;    // present only if machine_id read failed
  // Setup milestones already sent (true) or still owed (false). The key
  // "baseline" = an install that existed before milestones did: it sends none.
  milestones?: Record<string, boolean>;
  optOutReported?: boolean;
}

function defaultState(): AnalyticsState {
  return { optIn: true, lastPingedDate: "" };
}

// Set explicitly (headless-boot.ts sets "android"): the Android app runs this same
// backend, so process.platform cannot tell a phone from a computer.
let platformKind: AnalyticsPlatform = "desktop";
export function setAnalyticsPlatform(kind: AnalyticsPlatform): void {
  platformKind = kind;
}

function mapOs(platform: NodeJS.Platform): string {
  if (platform === "win32") return "win";
  if (platform === "darwin") return "mac";
  if (platform === "linux") return "linux";
  return "";
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

// A TEST COPY NEVER SENDS, and this is the one place that decides it (other exclusions are on the
// server, worker/src/lib/admin-filter.ts). Returns why this copy must send nothing, or null.
// Test scripts set YOUCODED_NO_ANALYTICS; CI is detected too, since CI installs real releases.
export function analyticsSuppression(
  env: NodeJS.ProcessEnv = process.env,
  version: string = app.getVersion(),
  official: boolean = OFFICIAL_BUILD,
): "smoke-test" | "switched-off" | "ci-machine" | "unofficial-build" | "test-build" | null {
  if (env.YOUCODED_SMOKE_TEST === "1") return "smoke-test";
  if (env.YOUCODED_NO_ANALYTICS === "1") return "switched-off";
  // GITHUB_ACTIONS is set on every GitHub runner. WHY not the generic CI=true: some
  // people export it in a shell profile, and launching the app from that terminal
  // would silently drop a real user. All our CI runs on GitHub.
  if (env.GITHUB_ACTIONS === "true") return "ci-machine";
  if (!official) return "unofficial-build";
  // Old "-releasetest" installs still exist; a "-test" tag is stamped official by the
  // release workflow. `+` covers build metadata (1.4.0-dev+abc).
  if (/-(dev|releasetest|test)([.+]|$)/.test(version)) return "test-build";
  return null;
}

function readState(): AnalyticsState | null {
  try {
    const raw = fs.readFileSync(ANALYTICS_FILE, "utf8");
    // A damaged file is copied aside and read as the OFF state below.
    const parsed: Partial<AnalyticsState> & { installId?: string; installReported?: boolean } =
      parseStoreText(ANALYTICS_FILE, raw) ?? { milestones: { baseline: true } };
    // Legacy installId / installReported are dropped: not copied here.
    return {
      // Damaged or missing optIn means OFF: a damaged file must never turn "opted out"
      // into "opted in".
      optIn: typeof parsed.optIn === "boolean" ? parsed.optIn : false,
      lastPingedDate: typeof parsed.lastPingedDate === "string" ? parsed.lastPingedDate : "",
      fallbackDeviceId: typeof parsed.fallbackDeviceId === "string" ? parsed.fallbackDeviceId : undefined,
      milestones: parsed.milestones && typeof parsed.milestones === "object" ? { ...parsed.milestones } : undefined,
      optOutReported: parsed.optOutReported === true ? true : undefined,
    };
  } catch (e) {
    // null ONLY when the file does not exist (a fresh install). A damaged file is an
    // existing install and must never be mistaken for a new one.
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    // An unreadable file means we cannot know they said yes, so nothing is sent.
    log("WARN", "analytics", "analytics state file unreadable; treating analytics as OFF", { code: (e as NodeJS.ErrnoException)?.code });
    return { ...defaultState(), optIn: false, milestones: { baseline: true }, unreadable: true };
  }
}

function writeState(state: AnalyticsState): void {
  if (state.unreadable) return; // the file holds the person's choice
  atomicWriteSync(ANALYTICS_FILE, JSON.stringify(state, null, 2));
}

export function getOptIn(): boolean {
  return (readState() ?? defaultState()).optIn;
}

export function setOptIn(value: boolean): void {
  const state = readState() ?? defaultState();
  if (state.unreadable) throw new Error('The analytics settings could not be read, so your choice was not saved.');
  const wasOn = state.optIn;
  state.optIn = value;
  writeState(state);
  // The opt-out notice: only on an on→off flip, once per device.
  if (wasOn && !value && !state.optOutReported && analyticsSuppression() === null) {
    reportOptOut().catch((e) => log("WARN", "analytics", "opt-out notice not recorded", { code: (e as NodeJS.ErrnoException)?.code }));
  }
}

async function reportOptOut(): Promise<void> {
  const team = await isTeamDevice();
  // No device hash: the person just asked us to stop identifying this device.
  const ok = await postEvent("/app/opt-out", {
    appVersion: app.getVersion(),
    platform: platformKind,
    os: platformKind === "android" ? "" : mapOs(process.platform),
    ...(team ? { team: true } : {}),
  });
  if (ok) {
    const state = readState() ?? defaultState();
    state.optOutReported = true;
    // Nobody awaits this: a refused save (a scanner holding the file) must not become an app-wide error.
    try { writeState(state); } catch (e) { log("WARN", "analytics", "could not record the opt-out notice", { code: (e as NodeJS.ErrnoException)?.code }); }
  }
}

export async function isTeamDevice(): Promise<boolean> {
  try {
    await fs.promises.access(TEAM_DEVICE_FILE);
    return true;
  } catch {
    return false;
  }
}

// Computes the device-id hash. Mutates state.fallbackDeviceId and persists
// the state file when the machine_id read fails.
export function deviceIdHash(state: AnalyticsState): string {
  let raw = "";
  let suffix: string = process.platform;
  if (platformKind === "android") {
    // ANDROID_ID from the Android shell (survives reinstalls; changing this formula changes
    // every phone's identity). Never node-machine-id here: on a phone it can answer
    // "localhost", which would merge every phone.
    raw = androidId;
    suffix = "android";
  } else {
    try {
      raw = machineIdSync(true);  // `true` = return raw machine_id rather than the SHA-256 of it
    } catch {
      // swallowed — caught by the length check below
    }
  }
  if (!raw || raw.length < 8) {
    if (!state.fallbackDeviceId) {
      state.fallbackDeviceId = randomUUID();
      writeState(state);
    }
    raw = `fallback:${state.fallbackDeviceId}`;
  }
  return createHmac("sha256", ANALYTICS_SALT)
    .update(`${raw}|${suffix}`)
    .digest("hex");
}

let androidId = "";
export function setAndroidId(id: string | undefined): void {
  androidId = typeof id === "string" ? id.trim() : "";
}

async function postEvent(p: string, body: unknown): Promise<boolean> {
  // Nothing from an iPhone: the counting service knows only "desktop" and "android"
  // (worker/src/app/routes.ts), so it would be miscounted. This one gate covers every message.
  if (hostOs() === 'ios') return false;
  try {
    const res = await fetch(`${API_BASE}${p}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ── Setup milestones ───────────────────────────────────────────────────────
// Kept in memory: chat sends note them, so the file is touched only for a NEW one.
// The list must match the server's (worker/src/app/routes.ts): a refused name is retried daily.
const MILESTONE_RE = /^(first_open|setup_signin|setup_done|setup_ready|first_message|setup_chose_[a-z]{1,24}|setup_failed_[a-z]{1,24})$/;
let known: Record<string, boolean> | null = null; // null until the first daily run loads it
const pendingBeforeLoad = new Set<string>();
let flushing: Promise<void> | null = null;

export function noteMilestone(name: Milestone): void {
  if (!MILESTONE_RE.test(name)) return;
  if (known === null) { pendingBeforeLoad.add(name); return; }
  if (known.baseline || name in known) return;
  known[name] = false;
  void flushMilestones();
}

// Sends every owed milestone. Never blocks: async file I/O only.
async function flushMilestones(): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    try {
      if (!known || known.baseline || analyticsSuppression() !== null) return;
      const owed = Object.keys(known).filter((k) => known![k] === false);
      if (owed.length === 0) return;
      const read = async (): Promise<AnalyticsState | null> => { try { return JSON.parse(await fs.promises.readFile(ANALYTICS_FILE, "utf8")); } catch { return null; } };
      const before = await read();
      if (!before?.optIn) return;
      // Wait for the daily run's hash: computing it runs a synchronous child process
      // (node-machine-id), too slow for a chat send.
      const hash = cachedHash;
      if (!hash) return;
      const team = await isTeamDevice();
      // Loop to pick up steps noted while sending; `tried` stops a failing send
      // from looping forever.
      const tried = new Set<string>();
      let batch = owed;
      while (batch.length > 0) {
        for (const milestone of batch) {
          tried.add(milestone);
          const ok = await postEvent("/app/milestone", {
            deviceIdHash: hash,
            appVersion: app.getVersion(),
            platform: platformKind,
            os: platformKind === "android" ? "" : mapOs(process.platform),
            milestone,
            ...(team ? { team: true } : {}),
          });
          if (ok) known[milestone] = true;
        }
        batch = Object.keys(known).filter((k) => known![k] === false && !tried.has(k));
      }
      // Re-read after the network: analytics may have been switched off or the date
      // saved meanwhile. Only the milestone record is ours to change.
      const latest = await read();
      if (!latest) return;
      latest.milestones = { ...known };
      await fs.promises.writeFile(ANALYTICS_FILE, JSON.stringify(latest, null, 2));
    } catch {
      // Analytics never surfaces an error; owed milestones retry on the next daily run.
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

// The hash the daily run computed; milestones flush only once it exists.
let cachedHash = "";

// Only a fresh install (no file) owes milestones. An existing file without them is marked
// "baseline" and never sends any, so long-time users don't look new.
function loadMilestones(state: AnalyticsState, fresh: boolean): void {
  if (!state.milestones) state.milestones = fresh ? { first_open: false } : { baseline: true };
  known = state.milestones;
  for (const name of pendingBeforeLoad) if (!known.baseline && !(name in known)) known[name] = false;
  pendingBeforeLoad.clear();
}

export async function runAnalyticsOnLaunch(): Promise<void> {
  // A suppressed copy must not even change the state file.
  if (analyticsSuppression() !== null) return;

  const loaded = readState();
  const state = loaded ?? defaultState();
  if (known === null) {
    loadMilestones(state, loaded === null);
    writeState(state);
  }
  if (!state.optIn) return;

  const today = todayUtc();
  if (state.lastPingedDate !== today) {
    const hash = deviceIdHash(state);
    cachedHash = hash;
    const team = await isTeamDevice();

    const ok = await postEvent("/app/heartbeat", {
      deviceIdHash: hash,
      appVersion: app.getVersion(),
      platform: platformKind,
      os: platformKind === "android" ? "" : mapOs(process.platform),
      ...(team ? { team: true } : {}),
    });
    if (ok) {
      // Re-read: a milestone flush may have written the file meanwhile.
      // (Read from disk, so a switch-off made while this was sending is kept.)
      const fresh = readState() ?? state;
      fresh.lastPingedDate = today;
      fresh.milestones = known ?? fresh.milestones;
      if (state.fallbackDeviceId) fresh.fallbackDeviceId = state.fallbackDeviceId;
      writeState(fresh);
    }
  } else if (!cachedHash) {
    cachedHash = deviceIdHash(state);
  }
  await flushMilestones();
}

// Capped because sleep pauses timers: one wait until midnight could run hours late.
const MAX_WAIT_MS = 3 * 60 * 60 * 1000;

// Milliseconds until the next UTC midnight (plus one second of margin so the
// check lands safely inside the new day), capped at MAX_WAIT_MS.
export function msUntilNextCheck(now: number = Date.now()): number {
  const d = new Date(now);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) + 1000;
  return Math.min(nextMidnight - now, MAX_WAIT_MS);
}

let dailyTimer: ReturnType<typeof setTimeout> | null = null;

// Sends today's heartbeat, then one per UTC day, so an app left open for days is counted.
export function startDailyHeartbeat(opts: { platform?: AnalyticsPlatform } = {}): void {
  if (opts.platform) setAnalyticsPlatform(opts.platform);
  if (dailyTimer) clearTimeout(dailyTimer);
  const tick = (): void => {
    // .catch first: a failed state-file write must neither surface as an
    // unhandled rejection nor stop the next day's check from being scheduled.
    void runAnalyticsOnLaunch().catch(() => {}).finally(() => {
      dailyTimer = setTimeout(tick, msUntilNextCheck());
      // Never keep the process alive just for analytics.
      dailyTimer.unref?.();
    });
  };
  tick();
}
