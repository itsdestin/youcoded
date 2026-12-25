import { isPhoneDeniedFile } from './phone-read-deny';
import { atomicWrite } from './atomic-write';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { discoverContext, RuleEntry } from './project/context-discovery';
import { ccProjectSlug } from './slug-encoding';
import { everyProjectInstructionsPath } from './harness/injection/project-instructions';
import { RECOGNIZED_INSTRUCTION_FILES, ContextGroup, ContextFile } from '../shared/project-context-types';
import { canonicalize } from '../shared/artifacts/canonicalize';
import { formatBytes as formatBytesShared } from '../shared/format-bytes';

const HOME = os.homedir();
const CLAUDE_DIR = path.join(HOME, '.claude');

async function exists(p: string): Promise<boolean> {
  try { await fs.promises.access(p); return true; } catch { return false; }
}

// basename → path of the instruction files found; the first directory wins.
async function findInstructionFiles(dirs: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const dir of dirs) {
    for (const name of RECOGNIZED_INSTRUCTION_FILES) {
      const p = path.join(dir, name);
      if (!out[name] && await exists(p)) out[name] = p;
    }
  }
  return out;
}

// A rule's `paths:` list, inline or block. None, or only "**", means the rule is eager.
export function parseRulePaths(frontmatter: string): string[] {
  const inline = /^\s*paths\s*:\s*\[(.*)\]\s*$/im.exec(frontmatter);
  if (inline) {
    return inline[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  }
  // Anchored to line start so `myPaths:` does not match.
  const blockStart = /^\s*paths\s*:\s*$/im.exec(frontmatter);
  if (!blockStart) return [];
  const afterKey = frontmatter.slice(blockStart.index + blockStart[0].length);
  const out: string[] = [];
  for (const line of afterKey.split('\n').slice(1)) {
    const item = /^\s*-\s*(.+)\s*$/.exec(line);
    if (!item) break; // next top-level key (e.g. last_verified:) ends the list
    out.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
  }
  return out;
}

async function readRules(rulesDir: string): Promise<RuleEntry[]> {
  let files: string[];
  try { files = (await fs.promises.readdir(rulesDir)).filter(f => f.endsWith('.md')); }
  catch { return []; }
  const out: RuleEntry[] = [];
  for (const file of files) {
    const absolutePath = path.join(rulesDir, file);
    let glob: string | undefined;
    try {
      const head = (await fs.promises.readFile(absolutePath, 'utf8')).slice(0, 2000);
      const fm = /^---\s*([\s\S]*?)\s*---/.exec(head)?.[1] ?? '';
      const paths = parseRulePaths(fm);
      const isEager = paths.length === 0 || (paths.length === 1 && paths[0] === '**');
      if (!isEager) glob = paths.length === 1 ? paths[0] : `${paths[0]} +${paths.length - 1} more`;
    } catch { /* unreadable rule — list it with no glob (renders as eager) */ }
    out.push({ file, glob, absolutePath });
  }
  return out;
}

// No per-file stat/read here: the isAllowed guard runs this on every read.
async function discoverContextGroups(projectPath: string): Promise<ContextGroup[]> {
  // Claude Code slugs realpath(cwd), falling back to the given path; match it.
  let resolved: string;
  try { resolved = fs.realpathSync.native(projectPath); } catch { resolved = projectPath; }
  const slug = ccProjectSlug(resolved);
  // In the Home project `.claude` is the every-project folder: its files are Global, not listed twice.
  const dotClaude = path.join(projectPath, '.claude');
  const isHome = path.resolve(dotClaude) === path.resolve(CLAUDE_DIR);
  const projInstr = await findInstructionFiles(isHome ? [projectPath] : [projectPath, dotClaude]);
  const globalInstr = await findInstructionFiles([CLAUDE_DIR]);
  const projRules = isHome ? [] : await readRules(path.join(dotClaude, 'rules'));
  const globalRules = await readRules(path.join(CLAUDE_DIR, 'rules'));

  const memoryDir = path.join(CLAUDE_DIR, 'projects', slug, 'memory');
  let memoryFiles: string[] = [];
  const memoryPaths: Record<string, string> = {};
  try {
    memoryFiles = (await fs.promises.readdir(memoryDir)).filter(f => f.endsWith('.md'));
    for (const f of memoryFiles) memoryPaths[f] = path.join(memoryDir, f);
  } catch { /* no memory dir for this project */ }

  const groups = discoverContext({
    projectRoot: projectPath, homeDir: HOME, projectSlug: slug,
    projectInstructionFiles: Object.keys(projInstr), projectInstructionPaths: projInstr,
    projectRules: projRules,
    globalInstructionFiles: Object.keys(globalInstr), globalInstructionPaths: globalInstr,
    globalRules,
    memoryFiles, memoryPaths,
  });
  return groups;
}

export async function listContext(projectPath: string, opts?: { refusePrivate?: boolean }): Promise<ContextGroup[]> {
  const groups = await discoverContextGroups(projectPath);
  await Promise.all(groups.flatMap((g) => g.files).map((f) => enrichContextFile(f, opts)));
  const everyChat = canonicalize(everyProjectInstructionsPath(), null);
  for (const g of groups) {
    if (g.scope === 'global' && !g.files.some((f) => canonicalize(f.absolutePath, null) === everyChat)) g.createPath = everyProjectInstructionsPath();
  }
  return groups;
}

const formatBytes = formatBytesShared;

// Frontmatter `description:`, else the first body line that is not a heading.
function deriveDescription(headRaw: string): string | undefined {
  let head = headRaw;
  const fm = /^---\s*([\s\S]*?)\s*---/.exec(head)?.[1];
  if (fm) {
    const d = /^\s*description\s*:\s*(.+)$/im.exec(fm)?.[1]?.trim();
    if (d) return d.replace(/^['"]|['"]$/g, '').slice(0, 120);
    const close = head.indexOf('---', 3);
    if (close !== -1) head = head.slice(close + 3);
  }
  for (const raw of head.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('---') || line.startsWith('<!--')) continue;
    return line.replace(/[*_`>]/g, '').trim().slice(0, 120);
  }
  return undefined;
}

async function enrichContextFile(f: ContextFile, opts?: { refusePrivate?: boolean }): Promise<void> {
  // For a phone, a denied file is not opened at all: this reads its first line.
  if (opts?.refusePrivate && await isPhoneDeniedFile(f.absolutePath)) return;
  try {
    const stat = await fs.promises.stat(f.absolutePath);
    f.size = formatBytes(stat.size);
  } catch { /* leave size undefined */ }
  try {
    const head = (await fs.promises.readFile(f.absolutePath, 'utf8')).slice(0, 4000);
    f.description = deriveDescription(head);
  } catch { /* leave description undefined */ }
}

// Only discovered context files may be read or written through these channels. Canonical
// comparison survives slash and drive-case differences.
async function isAllowed(projectPath: string, absolutePath: string): Promise<boolean> {
  const groups = await discoverContextGroups(projectPath);
  const target = canonicalize(absolutePath, null);
  return groups.some(g => g.files.some(f => canonicalize(f.absolutePath, null) === target));
}

// The two files that may be opened and saved before they exist: "Add your instructions" creates the
// every-project one, a project's "Add instructions" its own CLAUDE.md. A link pointing nowhere is NOT
// missing (lstat sees it), so a save never replaces the link.
async function notYetWritten(projectPath: string, absolutePath: string): Promise<boolean> {
  const target = canonicalize(absolutePath, null);
  if (target !== canonicalize(everyProjectInstructionsPath(), null)) {
    if (target !== canonicalize(path.join(projectPath, 'CLAUDE.md'), null)) return false;
    // Never creates a folder: the project must be there.
    const folder = await fs.promises.stat(projectPath).catch(() => null); // benign: a missing project folder is refused
    if (!folder?.isDirectory()) return false;
  }
  try { await fs.promises.lstat(absolutePath); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export async function readContextFile(projectPath: string, absolutePath: string): Promise<{ ok: boolean; content?: string; error?: string; secret?: boolean }> {
  if (await notYetWritten(projectPath, absolutePath)) return { ok: true, content: '' };
  if (!await isAllowed(projectPath, absolutePath)) return { ok: false, error: 'not-a-context-file' };
  // `secret`: a link ending at a password or key file, of which the editor keeps no draft.
  try { return { ok: true, content: await fs.promises.readFile(absolutePath, 'utf8'), ...(await isPhoneDeniedFile(absolutePath) ? { secret: true } : {}) }; }
  catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
}

export async function writeContextFile(projectPath: string, absolutePath: string, content: string): Promise<{ ok: boolean; error?: string }> {
  if (!await notYetWritten(projectPath, absolutePath) && !await isAllowed(projectPath, absolutePath)) return { ok: false, error: 'not-a-context-file' };
  // A link that points nowhere (an unplugged drive) would be replaced by a plain file. Said outright:
  // Windows lets such a link past the checks above.
  const own = await fs.promises.lstat(absolutePath).catch(() => null); // benign: no file yet is a normal write
  if (own?.isSymbolicLink() && !await fs.promises.stat(absolutePath).then(() => true, () => false)) return { ok: false, error: 'not-a-context-file' }; // benign: the refusal is the report
  // atomicWrite keeps a linked CLAUDE.md a link.
  try { await atomicWrite(absolutePath, content); return { ok: true }; }
  catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
}
