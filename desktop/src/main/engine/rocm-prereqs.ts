// Does this Linux machine have the AMD libraries the ROCm engine loads, and if not, what does the user type?
// The Linux tarball (unlike the Windows zip) bundles no HIP or BLAS library, so without them the engine dies
// at the first model load with a linker error.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import type { EngineBackend, EnginePrereqs } from '../../shared/engine-types';

/** The libraries the ROCm build links against. HIP is pinned to major 7, the ABI it was compiled against;
 *  the BLAS libraries match by name, since a pinned version would reject working machines. */
const REQUIRED_LIBS = ['libamdhip64.so.7', 'libhipblas.so', 'librocblas.so'] as const;

/** Where distribution ROCm (Arch) puts libraries `ldconfig` may not know about. */
const ROCM_LIB_DIR = '/opt/rocm/lib';

// Debian/Ubuntu need AMD's repository registered first, so there is no one-line command: link the quick-start.
const AMD_QUICK_START = 'https://rocm.docs.amd.com/projects/install-on-linux/en/latest/install/quick-start.html';
const AMD_INSTALL_LANDING = 'https://rocm.docs.amd.com/projects/install-on-linux/en/latest/';

/** Mirrors `EngineBackend` (rocm-prereqs.test.ts checks); enginePrereqs refuses anything else. */
const KNOWN_BACKENDS: ReadonlySet<string> = new Set<EngineBackend>(['vulkan', 'cpu', 'metal', 'cuda', 'rocm']);

/** The parts of /etc/os-release this module cares about. */
export interface OsRelease {
  id: string | null;          // ID= — 'cachyos', 'ubuntu', …
  idLike: string[];           // ID_LIKE= — the families it says it belongs to
  prettyName: string | null;  // PRETTY_NAME= (or NAME=) — what to show the user
}

/** Parse /etc/os-release. Values may be quoted and may contain '=', so split on the FIRST '='. */
export function parseOsRelease(text: string): OsRelease {
  const fields = new Map<string, string>();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip one matching pair of quotes; os-release quotes any value with spaces.
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1);
    }
    if (key) fields.set(key, value);
  }
  const id = fields.get('ID')?.trim().toLowerCase() || null;
  const idLike = (fields.get('ID_LIKE') ?? '').split(/\s+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const prettyName = fields.get('PRETTY_NAME')?.trim() || fields.get('NAME')?.trim() || null;
  return { id, idLike, prettyName };
}

/** Does a library file/soname satisfy one of REQUIRED_LIBS?
 *  `librocblas.so.5` satisfies `librocblas.so`; `libhipblasfoo.so` does not. */
function satisfiesLib(soname: string, required: string): boolean {
  return soname === required || soname.startsWith(`${required}.`);
}

/** Sonames from `ldconfig -p`: `\tlibrocblas.so.5 (libc6,x86-64) => /opt/rocm/lib/librocblas.so.5`. */
export function parseLdconfigSonames(stdout: string): string[] {
  const names: string[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\S+\.so(?:\.\S+)?)\s+\(/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

/** All three required libraries present in this list of sonames/filenames? */
export function hasAllRocmLibs(sonames: readonly string[]): boolean {
  return REQUIRED_LIBS.every((req) => sonames.some((name) => satisfiesLib(name, req)));
}

/** What the user should run on this distribution; `command` null means only docsUrl is shown.
 *  Verify package names, never guess them. Every command MUST be one line of printable ASCII: it is pasted
 *  into a real shell, where a carriage return would run it without a keypress. */
export function rocmSetupGuide(os: OsRelease | null): {
  distro: string | null; command: string | null; docsUrl: string;
  reason?: 'needs-amd-repo' | 'unknown-distro';
} {
  const distro = os?.prettyName ?? null;
  const family = new Set<string>([...(os?.id ? [os.id] : []), ...(os?.idLike ?? [])]);
  const inFamily = (...names: string[]) => names.some((n) => family.has(n));

  // Derivatives declare ID_LIKE=arch, so they need no listing.
  if (inFamily('arch', 'cachyos', 'manjaro', 'endeavouros')) {
    return { distro, command: 'sudo pacman -S --needed rocm-hip-runtime hipblas rocblas', docsUrl: AMD_INSTALL_LANDING };
  }
  // Fedora and RHEL rebuilds ship ROCm in their own repositories.
  if (inFamily('fedora', 'rhel', 'nobara')) {
    return { distro, command: 'sudo dnf install rocm-hip hipblas rocblas', docsUrl: AMD_INSTALL_LANDING };
  }
  // Debian family: no command (see AMD_QUICK_START). `reason` keeps the card from saying we did not
  // recognise the system.
  if (inFamily('ubuntu', 'debian', 'mint', 'linuxmint', 'pop')) {
    return { distro, command: null, docsUrl: AMD_QUICK_START, reason: 'needs-amd-repo' };
  }
  return { distro, command: null, docsUrl: AMD_INSTALL_LANDING, reason: 'unknown-distro' };
}

/** The readings `computeRocmPrereqs` needs, as an injectable seam so tests can
 *  drive the missing-tool and missing-file cases. Each reader returns null when
 *  the thing it reads is absent or unreadable — never throws. */
export interface RocmPrereqEnv {
  platform: string;
  /** `ldconfig -p` stdout; null when ldconfig is not installed or failed. */
  ldconfig(): string | null;
  /** Filenames in /opt/rocm/lib; null when that directory does not exist. */
  rocmLibDir(): string[] | null;
  /** /etc/os-release contents; null when there is no such file. */
  osRelease(): string | null;
}

export function computeRocmPrereqs(env: RocmPrereqEnv, backend: EngineBackend = 'rocm'): EnginePrereqs {
  // Windows bundles its ROCm runtime; `satisfied` makes the card offer a plain "Switch".
  if (env.platform === 'win32') {
    return {
      backend,
      satisfied: true,
      distro: null,
      command: null,
      docsUrl: AMD_INSTALL_LANDING,
      explainer: 'The AMD engine build for Windows already includes everything it needs.',
    };
  }

  const ldOut = env.ldconfig();
  const fromLdconfig = ldOut !== null && hasAllRocmLibs(parseLdconfigSonames(ldOut));
  // ldconfig may be absent or unaware of /opt/rocm; the engine finds the files there via its own library path.
  const dirFiles = fromLdconfig ? null : env.rocmLibDir();
  const fromRocmDir = dirFiles !== null && hasAllRocmLibs(dirFiles);

  const osText = env.osRelease();
  const os = osText !== null ? parseOsRelease(osText) : null;
  const guide = rocmSetupGuide(os);
  const satisfied = fromLdconfig || fromRocmDir;

  return {
    backend,
    satisfied,
    distro: guide.distro,
    command: satisfied ? null : guide.command,
    docsUrl: guide.docsUrl,
    // Only meaningful while something is actually missing.
    ...(satisfied || guide.command ? {} : { reason: guide.reason }),
    // The card shows this in both states; say what was found, never guess why it is missing.
    explainer: satisfied
      ? 'The ROCm engine loads AMD’s ROCm libraries from this computer, and they are already installed.'
      : 'The ROCm engine loads AMD’s ROCm libraries from this computer, and they are not installed yet.',
  };
}

// ---------- the real machine ----------

function realEnv(): RocmPrereqEnv {
  return {
    platform: process.platform,
    ldconfig: () => {
      try {
        // A missing ldconfig (not on PATH in minimal images) must fall back to the directory check, not stall.
        return execFileSync('ldconfig', ['-p'], {
          timeout: 4000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch { return null; }
    },
    rocmLibDir: () => {
      try { return fs.readdirSync(ROCM_LIB_DIR); } catch { return null; }
    },
    osRelease: () => {
      try { return fs.readFileSync('/etc/os-release', 'utf8'); } catch { return null; }
    },
  };
}

let cached: EnginePrereqs | undefined;

/** Cached: it shells out and `status()` runs on every engine event. `refresh` serves "Check again". */
export function checkRocmPrereqs(opts: { refresh?: boolean } = {}): EnginePrereqs {
  if (cached === undefined || opts.refresh) cached = computeRocmPrereqs(realEnv());
  return cached;
}


/** The `engine:prereqs` answer. Only ROCm on Linux has a prerequisite (CUDA's runtime is installed with it);
 *  every other build is satisfied. */
export function enginePrereqs(backend: string, opts: { refresh?: boolean } = {}): EnginePrereqs {
  if (backend === 'rocm') return checkRocmPrereqs(opts);
  // An allowlist, not a cast: an unknown name (from the remote path) must not be answered "nothing to install".
  if (!KNOWN_BACKENDS.has(backend)) {
    throw new Error(`Unknown engine build: ${backend}`);
  }
  return {
    backend: backend as EngineBackend,
    satisfied: true,
    distro: null,
    command: null,
    // Empty on purpose: unused when satisfied, and AMD's page is wrong for CUDA.
    docsUrl: '',
    explainer: 'This engine build brings everything it needs with it.',
  };
}
