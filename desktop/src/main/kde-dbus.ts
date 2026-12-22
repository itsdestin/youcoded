import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Rect } from '../shared/buddy-geometry';

const execFileAsync = promisify(execFile);

// Re-exported so KDE-only callers need not import buddy geometry.
export type { Rect };

// Plasma 6 ships `qdbus6`; some distros only have `qdbus`.
const QDBUS_CANDIDATES = ['qdbus6', 'qdbus'] as const;

// The work-area read is awaited before the first buddy window, so a bus that never answers would hang
// the buddy with no error. Real answers take milliseconds.
const KDE_CALL_TIMEOUT_MS = 4000;

/** Raw qdbus exec: rejects on spawn failure, non-zero exit or timeout. It does not judge stdout; kdeCall() does. */
export async function execQdbus(
  bin: string,
  args: string[],
  opts?: { timeoutMs?: number },
): Promise<string> {
  const { stdout } = await execFileAsync(
    bin,
    args,
    opts?.timeoutMs ? { timeout: opts.timeoutMs } : {},
  );
  return stdout;
}

// A negative result is not cached: the package may be installed later.
let cachedQdbusPath: string | null = null;

/** True when the program was not found at all (not merely ran and complained). */
function isMissingBinary(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

/** qdbus6, then qdbus; null = neither. Probes with `--help`, which needs no DBus service, so "not
 *  installed" stays separate from "KDE not up". */
export async function qdbusPath(): Promise<string | null> {
  if (cachedQdbusPath) return cachedQdbusPath;
  for (const candidate of QDBUS_CANDIDATES) {
    try {
      await execQdbus(candidate, ['--help'], { timeoutMs: KDE_CALL_TIMEOUT_MS });
      cachedQdbusPath = candidate;
      return candidate;
    } catch (err) {
      // The binary exists but exited non-zero on --help (older builds print
      // usage to stderr and exit 1). It is still the binary we want.
      if (!isMissingBinary(err)) {
        cachedQdbusPath = candidate;
        return candidate;
      }
      continue;
    }
  }
  return null;
}

export type KdeCallResult = { ok: true; stdout: string } | { ok: false; reason: string };

// qdbus writes its own complaints as "qdbus: <text>" / "qdbus6: <text>", and
// DBus transport errors surface as "Error: org.freedesktop.DBus.Error.*".
const QDBUS_COMPLAINT = /^qdbus[0-9]*: .*$/m;
const DBUS_ERROR_LINE = /^Error: org\.freedesktop\.DBus\.Error\..*$/m;

/**
 * The failure text of a qdbus run that EXITED ZERO, or null for a real answer. qdbus6 writes errors to
 * stdout with exit 0 (e.g. a struct without `--literal`), so the exit code cannot be trusted.
 */
export function qdbusStdoutFailure(stdout: string): string | null {
  const text = stdout.trim();
  if (!text) return 'the DBus call returned no output';
  const complaint = QDBUS_COMPLAINT.exec(text) ?? DBUS_ERROR_LINE.exec(text);
  if (complaint) return complaint[0].trim();
  return null;
}

/** Turns an execFile rejection into a reason string that reports what actually
 *  happened. Never substitutes a guessed cause for the real one. */
function describeExecError(bin: string, err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown; killed?: unknown };
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  if (stderr) return stderr.split('\n')[0].trim();
  if (typeof e?.message === 'string' && e.message.trim()) return e.message.trim();
  return `${bin} failed with no output`;
}

/** One qdbus call, judged by qdbusStdoutFailure. Every KDE read must use this, not raw execQdbus. */
export async function kdeCall(args: string[]): Promise<KdeCallResult> {
  const bin = await qdbusPath();
  if (!bin) return { ok: false, reason: 'no qdbus6 or qdbus binary was found on PATH' };
  let stdout: string;
  try {
    stdout = await execQdbus(bin, args, { timeoutMs: KDE_CALL_TIMEOUT_MS });
  } catch (err) {
    return { ok: false, reason: describeExecError(bin, err) };
  }
  const failure = qdbusStdoutFailure(stdout);
  if (failure) return { ok: false, reason: failure };
  return { ok: true, stdout };
}

export type KdeScreen = { name: string; enabled: boolean; bounds: Rect; scale: number };
export type KdeSession = { kwinMajor: number; wayland: boolean; screens: KdeScreen[] };

// Anchored on "KWin version": the block opens with a bare "Version" section header, and a loose match
// there would let Plasma 5 pass the KWin >= 6 gate.
const KWIN_VERSION = /^KWin version:\s*(\d+)/m;
const OPERATION_MODE = /^Operation Mode:\s*(.+)$/m;
// "Geometry: 0,0,1707x1067": x,y then WxH.
const SCREEN_GEOMETRY = /^(-?\d+),(-?\d+),(\d+)x(\d+)$/;

/** Parses supportInformation(): KWin major version, Wayland or not, and screens by name (Electron's
 *  `display.label` is not the "eDP-1" name). */
export function parseSupportInformation(text: string): KdeSession | null {
  const version = KWIN_VERSION.exec(text);
  if (!version) return null;
  const kwinMajor = Number(version[1]);
  if (!Number.isFinite(kwinMajor)) return null;
  const mode = OPERATION_MODE.exec(text);
  return {
    kwinMajor,
    wayland: (mode?.[1] ?? '').trim() === 'Wayland',
    screens: parseScreens(text),
  };
}

/** The `Screens` section: "Screen 0:" blocks of `Key: value` lines. Sections are underlined with "=" and
 *  screens with "-", which tells the next section from the next screen. */
function parseScreens(text: string): KdeScreen[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(
    (line, i) => line.trim() === 'Screens' && /^=+$/.test((lines[i + 1] ?? '').trim()),
  );
  if (start < 0) return [];

  const screens: KdeScreen[] = [];
  let fields: Map<string, string> | null = null;

  const flush = (): void => {
    if (!fields) return;
    const name = fields.get('Name')?.trim() ?? '';
    const geometry = SCREEN_GEOMETRY.exec(fields.get('Geometry')?.trim() ?? '');
    // No name: its work area cannot be asked for. No geometry: it cannot be matched to a display.
    if (name && geometry) {
      const enabledRaw = fields.get('Enabled')?.trim();
      const scale = Number(fields.get('Scale')?.trim());
      screens.push({
        name,
        // Absent means enabled: a different KWin format must not silently drop every screen (a screen
        // that is not there matches no Electron display anyway).
        enabled: enabledRaw === undefined ? true : enabledRaw === '1',
        bounds: {
          x: Number(geometry[1]),
          y: Number(geometry[2]),
          width: Number(geometry[3]),
          height: Number(geometry[4]),
        },
        scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
      });
    }
    fields = null;
  };

  for (let i = start + 2; i < lines.length; i++) {
    const line = lines[i].trim();
    // The next "====="-underlined header ends the Screens section.
    if (line && /^=+$/.test((lines[i + 1] ?? '').trim())) break;
    if (/^Screen \d+:$/.test(line)) {
      flush();
      fields = new Map();
      continue;
    }
    if (!fields) continue;   // e.g. the "Number of Screens: 1" line above the first screen
    const kv = /^([^:]+):\s*(.*)$/.exec(line);
    if (kv) fields.set(kv[1].trim(), kv[2]);
  }
  flush();
  return screens;
}

/** null = KWin not reachable, or its answer has no version line. */
export async function readKdeSession(): Promise<KdeSession | null> {
  const res = await kdeCall(['org.kde.KWin', '/KWin', 'org.kde.KWin.supportInformation']);
  if (!res.ok) return null;
  return parseSupportInformation(res.stdout);
}
