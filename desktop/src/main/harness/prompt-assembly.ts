// Assembled once per session: <env> is a session-start snapshot. Byte-stable; never add anything
// that changes between turns. The host supplies the ancestor instruction inventory; the sync
// reader remains for legacy single-file callers.
import { canRunPrograms } from '../headless/host-bridge';
import * as fs from 'fs';
import * as path from 'path';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { gitWouldOpenInstallWindow, noGitError } from '../git/mac-git-stub';
import type { PromptVariant } from './capability-profile';
import { variantOverlay } from './prompts/variants';
import { fitProjectInstructions } from './injection/injection-budget';
import { sharedDoctrine } from './prompts/shared-doctrine';
import { renderProjectInstructionFiles, type ProjectInstructionFile } from './injection/project-instructions';

// Optional fields keep older callers byte-identical. hasTools false (tool-less model) drops tool
// guidance and the variant overlay. The budget default assumes a roomy model.
const DEFAULT_INSTRUCTION_BUDGET_TOKENS = 20_000;

// supportsParallelToolCalls gates the batching rule (default off). audience 'parent' drops the
// writing-for-the-user block. presetName only labels the panel. gitSnapshot is computed off-thread
// by the caller; the sync shell-out is for the evaluator and tests.
export interface PromptInputs { presetBody: string; cwd: string; appVersion: string; promptVariant?: PromptVariant; hasTools?: boolean; instructionBudgetTokens?: number; supportsParallelToolCalls?: boolean; audience?: 'user' | 'parent'; canNotify?: boolean; presetName?: string; gitSnapshot?: string; projectInstructionFiles?: readonly ProjectInstructionFile[]; /** media tools attached (card 267) */ media?: boolean; pageNote?: string }

const GIT_TIMEOUT_MS = 3000;

function gitLine(branch: string, dirty: string): string {
  return `Git branch: ${branch}${dirty ? ` (${dirty.split('\n').length} uncommitted change(s))` : ' (clean)'}`;
}

// Only git's own exit 128 means "not a repository"; other failures report the state as unknown.
const NOT_A_REPO = 'Git: not a repository';
const GIT_UNKNOWN = 'Git: repository present (status could not be read)';
// Large status output overflows the 1 MB default. Missing git also counts as "no repository".
function probeSaysNoRepo(e: unknown): boolean {
  const { status, code } = e as { status?: unknown; code?: unknown };
  return status === 128 || code === 128 || code === 'ENOENT';
}
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function gitSnapshot(cwd: string): string {
  // stderr ignored: a non-git cwd would spam the log.
  const run = (args: string[]) => execFileSync('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  try { run(['rev-parse', '--is-inside-work-tree']); }
  catch (e) { return probeSaysNoRepo(e) ? NOT_A_REPO : GIT_UNKNOWN; }
  try {
    // A repo with no commits has no HEAD but has a branch name.
    let branch: string;
    try { branch = run(['rev-parse', '--abbrev-ref', 'HEAD']); } catch { branch = run(['symbolic-ref', '--short', 'HEAD']); }
    const dirty = run(['status', '--porcelain']);
    return gitLine(branch, dirty);
  } catch { return GIT_UNKNOWN; }
}

const execFileP = promisify(execFile);

// The same <env> git line as the sync form, byte for byte, with git run off the main thread.
export async function gitSnapshotAsync(cwd: string): Promise<string> {
  const run = async (args: string[]) => {
    if (await gitWouldOpenInstallWindow()) throw noGitError();
    return (await execFileP('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true })).stdout.trim();
  };
  // Only exit 128 means no repository.
  try { await run(['rev-parse', '--is-inside-work-tree']); }
  catch (e) { return probeSaysNoRepo(e) ? NOT_A_REPO : GIT_UNKNOWN; }
  try {
    let branch: string;
    try { branch = await run(['rev-parse', '--abbrev-ref', 'HEAD']); } catch { branch = await run(['symbolic-ref', '--short', 'HEAD']); }
    const dirty = await run(['status', '--porcelain']);
    return gitLine(branch, dirty);
  } catch { return GIT_UNKNOWN; }
}

// The instruction file this cwd resolves to (walk up to the git root; AGENTS.md before
// CLAUDE.md). Shared with the session-context panel so both name the same file.
export function findProjectInstructions(cwd: string): { path: string; name: string; text: string } | null {
  let dir = cwd;
  while (true) {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const p = path.join(dir, name);
      // An unreadable file must not stop the session opening.
      if (fs.existsSync(p)) {
        try { return { path: p, name, text: fs.readFileSync(p, 'utf8') }; } catch { return null; }
      }
    }
    // Checked after the files, so a root AGENTS.md is found; never walk past the repo.
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function projectInstructions(cwd: string, budgetTokens: number, files?: readonly ProjectInstructionFile[]): string | null {
  // One startup snapshot: never re-discover after disk contents changed.
  if (files) return renderProjectInstructionFiles(files);
  const found = findProjectInstructions(cwd);
  if (!found) return null;
  // The budget bounds the file body only, so a cut never leaves the tag unterminated.
  const { text: body } = fitProjectInstructions(found.text, budgetTokens, found.name);
  // Not sanitized: repo instruction files are trusted input and the tag is a label, not a
  // security boundary.
  return `<project-instructions source="${found.name}">\n${body}\n</project-instructions>`;
}

// One labelled piece of the prompt, shown in the panel's System tab. `id` is stable: the panel keys
// off it (`project` has its own tab).
export interface PromptPart { id: 'identity' | 'preset' | 'env' | 'project' | 'page' | 'doctrine' | 'steering'; label: string; text: string }

// assembleSystemPrompt is the join of these parts, so the panel shows THE prompt
// (prompt-assembly.test.ts pins the join).
export function assembleSystemPromptParts(i: PromptInputs): PromptPart[] {
  // A tool-less model gets no tool guidance or steering overlay.
  const hasTools = i.hasTools !== false;
  const parts: Array<PromptPart | null> = [
    {
      id: 'identity',
      label: 'Who it is',
      // The same prompt serves every model, so say it is not any vendor's product.
      text: 'You are the YouCoded assistant, an agentic AI running inside the YouCoded app. You may be running on any model the user chose, cloud or local — Claude, GPT, Grok, Gemini, Qwen, Gemma and others.',
    },
    { id: 'preset', label: i.presetName ? `Its assistant — ${i.presetName}` : 'Its assistant', text: i.presetBody },
    partOrNull('project', 'Your project instructions', projectInstructions(i.cwd, i.instructionBudgetTokens ?? DEFAULT_INSTRUCTION_BUDGET_TOKENS, i.projectInstructionFiles)),
    // A page's assistant (pages-finish step 3): the page it is about. Fixed for the session, like the parts around it.
    partOrNull('page', 'The page this chat is for', i.pageNote ?? null),
    {
      id: 'doctrine',
      label: 'How it works',
      // Composed by capability (prompts/shared-doctrine.ts).
      text: sharedDoctrine({
        audience: i.audience ?? 'user',
        notify: hasTools && i.canNotify === true,
        tools: hasTools,
        batching: hasTools && i.supportsParallelToolCalls === true && i.promptVariant !== 'local-small',
        compact: i.promptVariant === 'local-small',
        media: hasTools && i.media === true,
      }),
    },
    // No-op variants return '' and are filtered out.
    partOrNull('steering', 'Extra steering for this model', hasTools ? variantOverlay(i.promptVariant) : ''),
    // <env> is LAST: its date and git line change between sessions, and providers only reuse an
    // unchanged prefix. prompt-cache.ts splits at ENV_OPEN.
    {
      id: 'env',
      label: 'This computer and folder',
      text: [
        ENV_OPEN,
        `Working directory: ${i.cwd}`,
        // On iPhone process.platform says "linux", which misleads the model.
        canRunPrograms() ? `Platform: ${process.platform} (${process.arch})` : 'Platform: iPhone (iOS)',
        // An iPhone's built-in shell is not a computer's: the model must not tell the user to run commands.
        ...(canRunPrograms() ? [] : ['This device is an iPhone. The Bash tool is a built-in shell (about 80 commands plus git, node, python and network tools; no installs or sudo), and the person using it cannot run commands themselves: do not ask them to. Searching a big folder is faster with the Grep tool.']),
        `Date: ${new Date().toDateString()}`,
        // An iPhone cannot run `git`, so no line beats a false "not a repository".
        ...(canRunPrograms() ? [i.gitSnapshot ?? gitSnapshot(i.cwd)] : []),
        `YouCoded version: ${i.appVersion}`,
        '</env>',
      ].join('\n'),
    },
  ];
  // A null or empty part must not leave a blank in the prompt or panel.
  return parts.filter((p): p is PromptPart => p !== null && p.text !== '');
}

// Opening line of <env>; prompt-cache.ts finds the stable/volatile boundary by it.
export const ENV_OPEN = '<env note="snapshot at session start — use tools (Bash, Read) for current state">';

function partOrNull(id: PromptPart['id'], label: string, text: string | null): PromptPart | null {
  return text === null || text === '' ? null : { id, label, text };
}

export function assembleSystemPrompt(i: PromptInputs): string {
  return assembleSystemPromptParts(i).map((p) => p.text).join('\n\n');
}
