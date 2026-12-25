// Best-effort GPU probe. VRAM: non-null ONLY for a confidently probed dedicated
// GPU (an iGPU's memory is system RAM and would be counted twice); null only ever
// makes the estimate RAM-only, so bias to null. Shared pools (Apple Silicon, AMD
// APU) are flagged `sharedMemory`. Never throws; cached.
// Vendor/gfx target (for the faster-engine offer) has no safe side: a missed chip
// loses speed, a wrong one downloads an engine that dies at first load.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import type { GpuInfo, GpuVendor } from '../../shared/model-manager-types';
import type { BackendOption, EngineBackend } from '../../shared/engine-types';
import { pickAsset } from '../engine/engine-pin';

const GB = 1024 ** 3;
// Smaller readings are integrated-GPU carve-outs.
const MIN_DEDICATED_VRAM_BYTES = 2 * GB;
// Driver junk.
const MAX_PLAUSIBLE_VRAM_BYTES = 1024 * GB;

export interface EngineHardware { platform: string; arch: string; gfxTarget: string | null }

const NULL_GPU: GpuInfo = { name: null, totalVramBytes: null, vendor: null, gfxTarget: null };

export function parseNvidiaSmiMemory(stdout: string): number | null {
  // nvidia-smi MiB lines, one per GPU; take the largest, return bytes.
  const mibs = stdout.split('\n').map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  return mibs.length ? Math.max(...mibs) * 1024 * 1024 : null;
}

// Output of the PowerShell in readRegistryVram: one VRAM byte count per adapter.
// Not Win32_VideoController.AdapterRAM, which is 32-bit and caps at 4GB.
export function parseRegistryQwMemorySize(stdout: string): number | null {
  const vals = stdout.split('\n').map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0 && n <= MAX_PLAUSIBLE_VRAM_BYTES);
  return vals.length ? Math.max(...vals) : null;
}

// PCI vendor ids from /sys/class/drm/card*/device/vendor (0x1002 = AMD).
const PCI_VENDORS: Record<string, GpuVendor> = {
  '0x1002': 'amd', '0x10de': 'nvidia', '0x8086': 'intel',
};

/** Unknown ids → null. */
export function parseDrmVendorId(raw: string): GpuVendor | null {
  const id = raw.trim().toLowerCase();
  return PCI_VENDORS[id] ?? null;
}

/** Ranked NVIDIA, AMD, Intel: by whether a faster engine build exists. */
export function pickVendor(found: ReadonlyArray<GpuVendor | null>): GpuVendor | null {
  const order: GpuVendor[] = ['nvidia', 'amd', 'intel'];
  for (const v of order) if (found.includes(v)) return v;
  return null;
}

/** `gfx_target_version` → ROCm name: major*10000 + minor*100 + step, minor and
 *  step written in HEX (90010 → 'gfx90a'). 0 = not a GPU (the CPU node). */
export function gfxTargetName(version: number): string | null {
  // Under 10000 covers the CPU node's 0 and junk.
  if (!Number.isFinite(version) || version < 10000) return null;
  const major = Math.floor(version / 10000);
  const minor = Math.floor(version / 100) % 100;
  const step = version % 100;
  return `gfx${major}${minor.toString(16)}${step.toString(16)}`;
}

/** `key value` lines; null if absent. */
export function parseKfdGfxTargetVersion(properties: string): number | null {
  const m = /^gfx_target_version\s+(\d+)\s*$/m.exec(properties);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Windows: vendor from DriverDesc/ProviderName lines, same ranking as pickVendor. */
export function parseWindowsAdapterVendor(stdout: string): GpuVendor | null {
  const found: Array<GpuVendor | null> = [];
  for (const line of stdout.split('\n')) {
    const s = line.trim().toLowerCase();
    if (!s) continue;
    if (s.includes('nvidia')) found.push('nvidia');
    // ProviderName says 'Advanced Micro Devices'; DriverDesc 'AMD…' or 'ATI…'.
    else if (s.includes('advanced micro devices') || /\bamd\b/.test(s) || /\bati\b/.test(s) || s.includes('radeon')) found.push('amd');
    else if (s.includes('intel')) found.push('intel');
  }
  return pickVendor(found);
}

// Intel Macs: `VRAM (Total): 4 GB` from system_profiler. Bytes or null.
export function parseSystemProfilerVram(stdout: string): number | null {
  const re = /VRAM\s*\([^)]*\)\s*:\s*([\d.]+)\s*(MB|GB)/gi;
  let best: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stdout)) !== null) {
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const bytes = m[2].toUpperCase() === 'GB' ? n * GB : n * 1024 * 1024;
    if (best === null || bytes > best) best = bytes;
  }
  return best;
}

export interface KfdNodeInfo { simdCount: number; cpuCoresCount: number; localMemSize: number | null; }

export function parseKfdNode(properties: string): KfdNodeInfo {
  const num = (key: string): number | null => {
    const m = new RegExp(`^${key}\\s+(\\d+)\\s*$`, 'm').exec(properties);
    return m ? Number(m[1]) : null;
  };
  return { simdCount: num('simd_count') ?? 0, cpuCoresCount: num('cpu_cores_count') ?? 0, localMemSize: num('local_mem_size') };
}

/** Bytes; null = file absent. */
export interface AmdCardMemory { vramTotal: number | null; gttTotal: number | null; }

/** AMD on Linux. On an APU `mem_info_vram_total` is only the BIOS carve-out; the
 *  chip reaches carve-out + GTT allowance, which is system RAM (shared). APU =
 *  kfd GPU node with local_mem_size 0, or folded into the CPU node. Any
 *  discrete-looking node, or no kfd, keeps the dedicated reading, since adding
 *  GTT to a real card over-promises. */
export function amdLinuxPool(
  cards: ReadonlyArray<AmdCardMemory>,
  kfdNodes: ReadonlyArray<KfdNodeInfo> | null,
  totalMemBytes: number,
): { bytes: number; shared: boolean } | null {
  const gpuNodes = (kfdNodes ?? []).filter((n) => n.simdCount > 0);
  const allApu = gpuNodes.length > 0
    && gpuNodes.every((n) => n.cpuCoresCount > 0 || n.localMemSize === 0);
  if (allApu) {
    let best = 0;
    for (const c of cards) {
      const sum = (c.vramTotal ?? 0) + (c.gttTotal ?? 0);
      if (Number.isFinite(sum) && sum > best) best = sum;
    }
    // GTT is a permission, not extra memory.
    const bytes = Math.min(best, totalMemBytes);
    return bytes > 0 ? { bytes, shared: true } : null;
  }
  let best: number | null = null;
  for (const c of cards) {
    const n = c.vramTotal;
    if (n != null && Number.isFinite(n) && n > 0 && (best === null || n > best)) best = n;
  }
  return best === null ? null : { bytes: best, shared: false };
}

// Async: a cold PowerShell start takes seconds and would freeze the app.
function runCmd(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    // Timeout for a hung tool; windowsHide avoids a console flash.
    execFile(file, args, { timeout: 4000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : stdout); // missing tool, non-zero exit or timeout: all non-fatal
    });
  });
}

// Older NVIDIA drivers don't put nvidia-smi on PATH.
const WINDOWS_NVSMI = 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe';
async function runNvidiaSmi(args: string[]): Promise<string | null> {
  const out = await runCmd('nvidia-smi', args);
  return out ?? (process.platform === 'win32' ? runCmd(WINDOWS_NVSMI, args) : null);
}

async function readNvidiaSmiVram(): Promise<number | null> {
  const out = await runNvidiaSmi(['--query-gpu=memory.total', '--format=csv,noheader,nounits']);
  return out ? parseNvidiaSmiMemory(out) : null;
}

async function readNvidiaSmiName(): Promise<string | null> {
  const out = await runNvidiaSmi(['--query-gpu=name', '--format=csv,noheader']);
  if (!out) return null;
  const first = out.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  return first ?? null;
}

async function readRegistryVram(): Promise<number | null> {
  const cmd =
    "Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\*' " +
    "-Name 'HardwareInformation.qwMemorySize' -EA SilentlyContinue | " +
    "Select-Object -ExpandProperty 'HardwareInformation.qwMemorySize'";
  const out = await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd]);
  return out ? parseRegistryQwMemorySize(out) : null;
}

// Driver strings, to identify AMD without nvidia-smi. ForEach-Object because
// `Select-Object -ExpandProperty` takes only ONE property and would print nothing.
function readWindowsAdapterStrings(): Promise<string | null> {
  const cmd =
    "Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\*' " +
    "-EA SilentlyContinue | ForEach-Object { $_.DriverDesc; $_.ProviderName }";
  return runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd]);
}

function readLinuxVendor(): GpuVendor | null {
  // Card numbering is sparse; `^card\d+$` excludes connectors like card1-DP-1.
  try {
    const base = '/sys/class/drm';
    const found: Array<GpuVendor | null> = [];
    for (const card of fs.readdirSync(base).filter((d) => /^card\d+$/.test(d))) {
      try {
        found.push(parseDrmVendorId(fs.readFileSync(`${base}/${card}/device/vendor`, 'utf8')));
      } catch { /* a card without the file — skip. */ }
    }
    return pickVendor(found);
  } catch {
    return null; // no /sys/class/drm (container): unknown, not "none"
  }
}

/** Every GPU's gfx target, in node order (node 0 is the CPU). */
function readKfdGfxTargets(): string[] {
  // No kfd (amdkfd not loaded) = unknown target.
  const base = '/sys/class/kfd/kfd/topology/nodes';
  let nodes: string[] = [];
  try { nodes = fs.readdirSync(base); } catch { return []; }  // benign: no kfd = unknown chip
  const ordered = nodes.filter((n) => /^\d+$/.test(n)).sort((a, b) => Number(a) - Number(b));
  const found: string[] = [];
  for (const node of ordered) {
    try {
      const v = parseKfdGfxTargetVersion(fs.readFileSync(`${base}/${node}/properties`, 'utf8'));
      const name = v === null ? null : gfxTargetName(v);
      if (name) found.push(name);
    } catch { /* benign: unreadable node — skip. */ }
  }
  return found;
}

/** The one chip this computer's graphics is, for choosing an engine built for it. Null whenever that is
 *  not certain: two different AMD chips, an NVIDIA card (whose engine must not be swapped), no kfd. */
export function soleGfxTarget(vendor: GpuVendor | null, targets: readonly string[]): string | null {
  if (vendor !== 'amd' || targets.length === 0) return null;
  return targets.every((t) => t === targets[0]) ? targets[0] : null;
}

/** What the engine choice depends on. Synchronous (a few sysfs reads): it is needed before the first
 *  install, where detectGpu() may not have run. */
export function engineHardware(): EngineHardware | null {
  if (process.platform !== 'linux') return null;
  return { platform: process.platform, arch: process.arch, gfxTarget: soleGfxTarget(readLinuxVendor(), readKfdGfxTargets()) };
}

async function detectWindows(): Promise<GpuInfo> {
  // The registry figure can include an iGPU carve-out, hence the floor.
  const [smi, reg] = await Promise.all([readNvidiaSmiVram(), readRegistryVram()]);
  // Vendor is separate from VRAM and has no floor: AMD laptop chips report none.
  const adapters = smi != null ? null : await readWindowsAdapterStrings();
  const vendor: GpuVendor | null = smi != null ? 'nvidia'
    : (adapters ? parseWindowsAdapterVendor(adapters) : null);
  const regDedicated = reg != null && reg >= MIN_DEDICATED_VRAM_BYTES ? reg : null;
  const candidates = [smi, regDedicated].filter((n): n is number => n != null && n >= MIN_DEDICATED_VRAM_BYTES);
  // No kfd equivalent on Windows.
  if (!candidates.length) return { ...NULL_GPU, vendor };
  const totalVramBytes = Math.max(...candidates);
  // Name only when nvidia-smi produced the figure.
  const name = smi != null ? await readNvidiaSmiName() : null;
  return { name, totalVramBytes, vendor, gfxTarget: null };
}

async function detectMac(): Promise<GpuInfo> {
  // Apple Silicon shares system RAM and Metal caps the GPU's share.
  if (process.arch === 'arm64') {
    // No gfxTarget: Metal is already the best backend. sharedMemory: don't add to RAM.
    return {
      name: 'Apple Silicon (unified memory)', totalVramBytes: Math.floor(os.totalmem() * 0.7),
      vendor: 'apple', gfxTarget: null, sharedMemory: true,
    };
  }
  // Intel Mac: vendor stays null; no faster build exists on macOS anyway.
  const out = await runCmd('system_profiler', ['SPDisplaysDataType']);
  const vram = out ? parseSystemProfilerVram(out) : null;
  if (vram == null || vram < MIN_DEDICATED_VRAM_BYTES) return NULL_GPU;
  return { name: null, totalVramBytes: vram, vendor: null, gfxTarget: null };
}

function readAmdSysfsPool(): { bytes: number; shared: boolean } | null {
  // amdLinuxPool decides what these mean.
  try {
    const base = '/sys/class/drm';
    const cards = fs.readdirSync(base).filter((d) => /^card\d+$/.test(d));
    const readNum = (p: string): number | null => {
      try {
        const n = Number(fs.readFileSync(p, 'utf8').trim());
        return Number.isFinite(n) && n > 0 ? n : null;
      } catch { return null; } // no such file (non-AMD)
    };
    const mems: AmdCardMemory[] = cards
      .map((card) => ({
        vramTotal: readNum(`${base}/${card}/device/mem_info_vram_total`),
        gttTotal: readNum(`${base}/${card}/device/mem_info_gtt_total`),
      }))
      .filter((m) => m.vramTotal !== null || m.gttTotal !== null);
    let nodes: KfdNodeInfo[] | null = null;
    try {
      const kfd = '/sys/class/kfd/kfd/topology/nodes';
      nodes = fs.readdirSync(kfd).filter((n) => /^\d+$/.test(n)).flatMap((n) => {
        try { return [parseKfdNode(fs.readFileSync(`${kfd}/${n}/properties`, 'utf8'))]; } catch { return []; }
      });
    } catch { nodes = null; } // no amdkfd: cannot tell an APU apart
    return amdLinuxPool(mems, nodes, os.totalmem());
  } catch {
    return null;
  }
}

async function detectLinux(): Promise<GpuInfo> {
  // Read vendor first: the VRAM branches return early, and an AMD laptop chip that
  // lost its vendor would never be offered ROCm.
  const vendor = readLinuxVendor();
  // Lowest-numbered GPU wins.
  const gfxTarget = vendor === 'amd' ? (readKfdGfxTargets()[0] ?? null) : null;
  const smi = await readNvidiaSmiVram();
  if (smi != null && smi >= MIN_DEDICATED_VRAM_BYTES) {
    // nvidia-smi wins even if sysfs named another card (hybrid laptops).
    return { name: await readNvidiaSmiName(), totalVramBytes: smi, vendor: 'nvidia', gfxTarget: null };
  }
  const amd = readAmdSysfsPool();
  if (amd != null && amd.bytes >= MIN_DEDICATED_VRAM_BYTES) {
    return {
      name: null, totalVramBytes: amd.bytes, vendor: vendor ?? 'amd', gfxTarget,
      ...(amd.shared ? { sharedMemory: true } : {}),
    };
  }
  return { ...NULL_GPU, vendor, gfxTarget };
}

let cached: Promise<GpuInfo> | undefined;

/** Never throws. The PROMISE is cached so concurrent callers share one probe. */
export function detectGpu(): Promise<GpuInfo> {
  cached ??= (async () => {
    switch (process.platform) {
      case 'win32': return detectWindows();
      case 'darwin': return detectMac();
      case 'linux': return detectLinux();
      default: return NULL_GPU;
    }
  })().catch(() => NULL_GPU);
  // A top-level throw still degrades to RAM-only.
  return cached;
}

/** ROCm's label must not promise "faster": measured, it writes replies slower than
 *  Vulkan and its reading fades once other chats are kept (docs/engine-dependencies.md). */
const BACKEND_LABELS: Partial<Record<EngineBackend, string>> = {
  cuda: 'Switch to CUDA (faster on NVIDIA)',
  rocm: 'Try ROCm (AMD) — usually slower in real use',
};

export interface BackendOptionInput {
  platform: string; // process.platform
  arch: string; // process.arch
  vendor: GpuVendor | null;
  gfxTarget: string | null;
  /** Never offered back. */
  installedBackend: EngineBackend | null;
  rocmPrereqsSatisfied: boolean;
}

/** Faster builds this machine may be offered. Pure so gates are testable.
 *  CUDA/ROCm follow what `pickAsset` has; Linux ROCm also needs the chip in THAT
 *  row's gfx list (it differs from Windows'). Windows ROCm bundles its runtime and
 *  needs no check. Apple and Intel get nothing: Metal/Vulkan are already fastest. */
export function backendOptions(input: BackendOptionInput): BackendOption[] {
  const { platform, arch, vendor, gfxTarget, installedBackend, rocmPrereqsSatisfied } = input;
  const offer = (backend: EngineBackend, state: BackendOption['state']): BackendOption[] => {
    if (backend === installedBackend) return []; // never offer what is running
    if (!pickAsset(platform, arch, backend)) return []; // no asset for this platform/arch
    return [{ backend, label: BACKEND_LABELS[backend] ?? `Switch to ${backend}`, state }];
  };

  if (vendor === 'nvidia') return offer('cuda', 'ready');

  if (vendor === 'amd') {
    const asset = pickAsset(platform, arch, 'rocm');
    if (!asset) return [];
    if (platform === 'win32') return offer('rocm', 'ready');
    // A row without gfxTargets means a bad pin: refuse, the failure is a dead engine.
    const targets = asset.gfxTargets;
    if (!targets || !gfxTarget || !targets.includes(gfxTarget)) return [];
    return offer('rocm', rocmPrereqsSatisfied ? 'ready' : 'needs-prereqs');
  }

  return []; // apple, intel, or nothing detected
}

/** GPU name for the card, from the marker's `devices`; null = "Processor only".
 *  Trust the writer's `isGpu`, never guess from `backend` (llvmpipe reports as
 *  `Vulkan0`). The marker is unvalidated JSON and may lack the key. The driver's
 *  parenthetical is stripped. */
export function gpuDeviceName(devices: unknown): string | null {
  if (!Array.isArray(devices)) return null;
  for (const d of devices) {
    if (!d || typeof d !== 'object') continue;
    const { isGpu, name } = d as { isGpu?: unknown; name?: unknown };
    if (isGpu !== true) continue;
    if (typeof name !== 'string' || !name.trim()) continue;
    const stripped = name.replace(/\s*\([^)]*\)\s*$/, '').trim();
    return stripped || name.trim();
  }
  return null;
}
