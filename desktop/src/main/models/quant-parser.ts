// GGUF filename → quant metadata (pure; fixtures pin each naming family).
// Helper files (projectors, drafters) are denylisted as not chat models, but the
// projector is attached to every QuantOption so it can be downloaded.
import type { ManifestVisionFile, QuantOption } from '../../shared/model-manager-types';

export interface ParsedGgufName {
  base: string;
  quant: string; // includes UD- for dynamic quants
  dynamic: boolean; // unsloth dynamic
  part: { index: number; of: number } | null;
}

// Optional UD-, optional leading float ("double" quant, so f16-q8_0 and
// bf16-q8_0 don't collide), then the quant, anchored on a separator and .gguf.
// Case-insensitive (lowercase names are common) and '.' as well as '-'
// (TheBloke, mradermacher). The denylist must run first. Returned as written:
// manifests and backfill need Hugging Face's exact string.
const NAME_RE = /^(.+?)[-.](UD-)?((?:(?:BF16|F16|F32)-)?(?:(?:I?Q\d+_[A-Z0-9_]+)|Q\d+|F16|F32|BF16|MXFP4_MOE|MXFP4))(?:-(\d{5})-of-(\d{5}))?\.gguf$/i;

// Helper files (projectors, speculative-decode drafters), matched on basename.
// Separator-anchored, not start-anchored: names like `model.mmproj-Q8_0.gguf`
// exist. Whole tokens only, so `smtp`/`drafty`/`Eagle` stay models. An unlisted
// drafter would be offered as the model, or collide with its quant key.
const AUX_BASENAME_RE = /(^|[-_.])(mmproj|(?:mtp|draft|drafter|dspark\d*|dflash\d*|eagle\d+)(?=[-_.]|$))/i;

/** Exported so the external-folder scan reuses this exact check. */
export function isHelperGgufFile(fileNameOrPath: string): boolean {
  const base = fileNameOrPath.split('/').pop() ?? fileNameOrPath;
  return AUX_BASENAME_RE.test(base);
}

export function parseGgufName(fileName: string): ParsedGgufName | null {
  const base = fileName.split('/').pop() ?? fileName; // may be repo-relative
  if (AUX_BASENAME_RE.test(base)) return null; // projector / draft model
  const m = NAME_RE.exec(base);
  if (!m) return null;
  return {
    base: m[1],
    quant: `${m[2] ?? ''}${m[3]}`,
    dynamic: m[2] !== undefined, // pattern is case-insensitive
    part: m[4] ? { index: Number(m[4]), of: Number(m[5]) } : null,
  };
}

export function quantDescription(quant: string): string {
  // Strip the leading float so f16-q8_0 reads as Q8_0.
  const q = quant.replace(/^UD-/i, '').replace(/^(BF16|F16|F32)-(?=.)/i, '').toUpperCase();
  if (/^MXFP4/.test(q)) return 'Native 4-bit — the format this model ships in, recommended';
  if (/^(F16|F32|BF16)$/.test(q)) return 'Original precision — largest download, no quality loss';
  if (/^Q8/.test(q)) return 'Highest quality quantization — near-original output';
  if (/^Q6/.test(q)) return 'Very high quality — slightly smaller than Q8';
  if (/^Q5/.test(q)) return 'High quality — a good step down in size';
  // Case-insensitive: publisher casing is kept.
  if (/^Q4/.test(q)) return /^UD-/i.test(quant)
    ? 'Recommended — unsloth dynamic quant, best quality for the size'
    : 'Recommended balance of quality and size';
  // IQ4 starts with "I" and would otherwise read as the smallest.
  if (/^IQ4/.test(q)) return 'Good quality — tightly packed 4-bit, a little smaller than Q4';
  if (/^(I?Q3)/.test(q)) return 'Compact — noticeable quality loss on hard tasks';
  return 'Smallest — significant quality loss, fits tight machines';
}

interface TreeFile { path: string; size: number; sha256: string | null; }

// Projector by basename, separator-anchored like the denylist.
const MMPROJ_BASENAME_RE = /(^|[-_.])mmproj.*\.gguf$/i;

/** Also used by cache-scan, so disk and repo agree a projector is not a part. */
export function isVisionProjectorFile(fileNameOrPath: string): boolean {
  const base = fileNameOrPath.split('/').pop() ?? fileNameOrPath;
  return MMPROJ_BASENAME_RE.test(base);
}

// F16, then BF16, then first listed; F32 only if nothing else. Token-anchored so
// BF16 never matches as F16.
function projectorRank(basename: string): number {
  if (/[-_.]F16\.gguf$/i.test(basename)) return 0;
  if (/[-_.]BF16\.gguf$/i.test(basename)) return 1;
  return 2;
}

/** null for a text-only repo. */
export function findVisionFile(files: TreeFile[]): ManifestVisionFile | null {
  let best: { file: TreeFile; rank: number } | null = null;
  for (const f of files) {
    const base = f.path.split('/').pop() ?? f.path;
    if (!isVisionProjectorFile(base)) continue;
    const rank = projectorRank(base);
    // Ties keep listing order.
    if (best === null || rank < best.rank) best = { file: f, rank };
  }
  return best === null ? null : { path: best.file.path, size: best.file.size, sha256: best.file.sha256 };
}

/** Group files into quant options; incomplete split sets are dropped. The
 *  projector is `visionFile`, never in `files`, which defines completeness. */
export function groupQuantOptions(files: TreeFile[]): QuantOption[] {
  // Found first; the loop still skips mmproj files.
  const visionFile = findVisionFile(files);
  // Key by folder + name + quant: one repo can hold variants at the same quant,
  // which would otherwise merge and both be dropped.
  type Entry = { quant: string; base: string; dir: string; files: { path: string; size: number; sha256: string | null; part: number }[]; of: number };
  const byQuant = new Map<string, Entry>();
  for (const f of files) {
    const parsed = parseGgufName(f.path);
    if (!parsed) continue;
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    const k = `${dir}\0${parsed.base}\0${parsed.quant}`;
    const entry = byQuant.get(k) ?? { quant: parsed.quant, base: parsed.base, dir, files: [], of: parsed.part?.of ?? 1 };
    entry.of = Math.max(entry.of, parsed.part?.of ?? 1);
    entry.files.push({ path: f.path, size: f.size, sha256: f.sha256, part: parsed.part?.index ?? 1 });
    byQuant.set(k, entry);
  }
  const variants = variantLabels([...byQuant.values()]);
  const out: QuantOption[] = [];
  for (const entry of byQuant.values()) {
    const quant = entry.quant;
    entry.files.sort((a, b) => a.part - b.part);
    const indices = entry.files.map((f) => f.part);
    const complete = indices.length === entry.of && indices.every((idx, i) => idx === i + 1);
    if (!complete) continue; // incomplete split set
    out.push({
      quant,
      description: quantDescription(quant),
      files: entry.files.map((f) => f.path),
      totalSizeBytes: entry.files.reduce((s, f) => s + f.size, 0),
      sha256ByFile: Object.fromEntries(entry.files.map((f) => [f.path, f.sha256])),
      ...(variants.get(entry) ? { variant: variants.get(entry) } : {}),
      // Both keys absent for text-only repos.
      ...(visionFile ? { visionFile, visionBytes: visionFile.size } : {}),
    });
  }
  return out.sort((a, b) => a.totalSizeBytes - b.totalSizeBytes);
}

/** Words telling apart options that share a quant (name remainder or folder);
 *  none for the plain one or for unique quants. */
function variantLabels<E extends { quant: string; base: string; dir: string }>(entries: E[]): Map<E, string> {
  const out = new Map<E, string>();
  const byQuant = new Map<string, E[]>();
  for (const e of entries) (byQuant.get(e.quant) ?? byQuant.set(e.quant, []).get(e.quant)!).push(e);
  for (const group of byQuant.values()) {
    if (group.length < 2) continue;
    const prefix = sharedNamePrefix(group.map((e) => e.base));
    for (const e of group) {
      const rest = e.base.slice(prefix.length).replace(/^[-_.]+|[-_.]+$/g, '');
      const label = rest || (group.some((o) => o.base === e.base && o.dir !== e.dir) ? e.dir : '');
      if (label) out.set(e, label);
    }
  }
  return out;
}

/** Longest shared start, cut to a whole word. */
function sharedNamePrefix(names: string[]): string {
  let p = names[0] ?? '';
  for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  if (names.every((n) => n.length === p.length || /[-_.]/.test(n[p.length]))) return p;
  const cut = Math.max(p.lastIndexOf('-'), p.lastIndexOf('_'), p.lastIndexOf('.'));
  return cut < 0 ? '' : p.slice(0, cut);
}
