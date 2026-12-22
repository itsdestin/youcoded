// Assembled ONCE per session: the <env> values are a SNAPSHOT at
// session start, labeled as such — the model uses tools for current state.
// Byte-stable by construction; do NOT add anything that changes between turns.
//
// WHY not reuse project-context.ts / context-discovery.ts: the former is a pure
// mapper over pre-computed basenames and the latter only scans the exact project
// dir + .claude (async, for the context UI). Production now supplies the
// asynchronously captured ancestor inventory; the sync reader remains for
// legacy single-file callers and Claude Code context compatibility.
import { canRunPrograms } from '../headless/host-bridge';
import * as fs from 'fs';
import * as path from 'path';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import type { PromptVariant } from './capability-profile';
import { variantOverlay } from './prompts/variants';
import { fitProjectInstructions } from './injection/injection-budget';
import { sharedDoctrine } from './prompts/shared-doctrine';
import { renderProjectInstructionFiles, type ProjectInstructionFile } from './injection/project-instructions';

// promptVariant is the capability-profile steering overlay (see prompts/variants.ts).
// Optional so pre-variant callers assemble byte-identically; only local-small adds text.
// hasTools defaults true; a tool-less model (profile.supportsTools === false, e.g.
// Gemma 3n) sets it false so the assembled prompt drops BOTH the tool-guidance line
// and the variant overlay — every overlay references tools the model doesn't have.
// instructionBudgetTokens bounds the project-instruction file (see below). It is
// optional so pre-budget callers and tests assemble unchanged; the ONE production
// caller (native-session-host) always passes the session profile's real value.
// The default matches CLOUD_DEFAULT.injectionBudgetTokens — a frontier-sized
// allowance, i.e. "assume roomy" for a caller that never told us the model.
const DEFAULT_INSTRUCTION_BUDGET_TOKENS = 20_000;

// supportsParallelToolCalls (profile.supportsParallelToolCalls) gates the
// batching rule in the shared doctrine; default false so pre-existing callers
// (and the evaluator, which passes no profile) never tell a model to batch.
// audience: 'parent' for a specialist (its reader is the parent model, not the
// person) — drops the writing-for-the-user block. Default 'user'.
// presetName is LABEL-ONLY: it names the preset in the session-context panel and
// never reaches the model, so passing it cannot change a single byte of the
// assembled prompt. Optional so every existing caller assembles unchanged.
// gitSnapshot: the <env> git line, computed AHEAD by the caller with
// gitSnapshotAsync (2026-09-16 C3). When absent the sync shell-out below runs,
// which only the evaluator and tests should reach — see the WHY on gitSnapshotAsync.
export interface PromptInputs { presetBody: string; cwd: string; appVersion: string; promptVariant?: PromptVariant; hasTools?: boolean; instructionBudgetTokens?: number; supportsParallelToolCalls?: boolean; audience?: 'user' | 'parent'; canNotify?: boolean; presetName?: string; gitSnapshot?: string; projectInstructionFiles?: readonly ProjectInstructionFile[]; /** media tools attached (card 267) */ media?: boolean }

const GIT_TIMEOUT_MS = 3000;

function gitLine(branch: string, dirty: string): string {
  return `Git branch: ${branch}${dirty ? ` (${dirty.split('\n').length} uncommitted change(s))` : ' (clean)'}`;
}

// WHY: the old catch-all turned EVERY git failure into "not a repository", so a
// fresh `git init` (no commits yet), a slow huge repo, or a huge change list made
// the model think git was missing. Now only git's own "not a repository" failure
// (exit 128 from the is-inside-work-tree probe) says that; other failures say
// the state is unknown instead of claiming there is no git.
const NOT_A_REPO = 'Git: not a repository';
const GIT_UNKNOWN = 'Git: repository present (status could not be read)';
// 64 MB: status on a tree with tens of thousands of changes overflows the 1 MB default.
// WHY: git not installed (spawn ENOENT) means there is no usable repository
// either; saying "repository present" would invite the model to run git commands
// that cannot work. Exit 128 and a missing git binary both mean "no git here".
function probeSaysNoRepo(e: unknown): boolean {
  const { status, code } = e as { status?: unknown; code?: unknown };
  return status === 128 || code === 128 || code === 'ENOENT';
}
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function gitSnapshot(cwd: string): string {
  // stdio ignores stderr so a non-git cwd doesn't spam the main-process log
  // with `fatal: not a repository`.
  const run = (args: string[]) => execFileSync('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  try { run(['rev-parse', '--is-inside-work-tree']); }
  catch (e) { return probeSaysNoRepo(e) ? NOT_A_REPO : GIT_UNKNOWN; }
  try {
    // WHY symbolic-ref fallback: a repo with no commits has no HEAD to resolve,
    // but it still has a branch name.
    let branch: string;
    try { branch = run(['rev-parse', '--abbrev-ref', 'HEAD']); } catch { branch = run(['symbolic-ref', '--short', 'HEAD']); }
    const dirty = run(['status', '--porcelain']);
    return gitLine(branch, dirty);
  } catch { return GIT_UNKNOWN; }
}

const execFileP = promisify(execFile);

/**
 * The same <env> git line as the sync form, byte for byte, with the two git
 * commands run OFF the main thread.
 *
 * WHY (2026-09-16 smoothness sweep, C3): the sync form ran on every session
 * create and resume — and, since specialists, on every helper the model spawns
 * mid-turn — holding the whole main process for up to two 3 s timeouts on a
 * big or dirty repo. The host now awaits this before assembling and passes the
 * string in; the prompt stays byte-stable because the string is identical.
 * Kept separate from findProjectInstructions' walk, which is a few stats.
 */
export async function gitSnapshotAsync(cwd: string): Promise<string> {
  const run = async (args: string[]) => (await execFileP('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true })).stdout.trim();
  // WHY: see NOT_A_REPO above — only git's exit 128 means "no repository".
  try { await run(['rev-parse', '--is-inside-work-tree']); }
  catch (e) { return probeSaysNoRepo(e) ? NOT_A_REPO : GIT_UNKNOWN; }
  try {
    let branch: string;
    try { branch = await run(['rev-parse', '--abbrev-ref', 'HEAD']); } catch { branch = await run(['symbolic-ref', '--short', 'HEAD']); }
    const dirty = await run(['status', '--porcelain']);
    return gitLine(branch, dirty);
  } catch { return GIT_UNKNOWN; }
}

/** The root instruction file this cwd resolves to, if any: its absolute path and
 *  its FULL text. Split out from projectInstructions() (2026-09-10) so the
 *  session-context panel can name and re-read the same file the prompt was built
 *  from, rather than repeating the walk-up and risking a different answer.
 *
 *  Walk up from cwd to the git root (or filesystem root), first hit wins:
 *  AGENTS.md is the cross-tool standard; CLAUDE.md read as fallback (§3.4). */
export function findProjectInstructions(cwd: string): { path: string; name: string; text: string } | null {
  let dir = cwd;
  while (true) {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const p = path.join(dir, name);
      // Read inside the existsSync branch and tolerate a failure: a file that
      // exists but cannot be read (a permission bite, a race with an editor)
      // must not take the whole session down before it opens.
      if (fs.existsSync(p)) {
        try { return { path: p, name, text: fs.readFileSync(p, 'utf8') }; } catch { return null; }
      }
    }
    // .git check runs AFTER trying the files, so a root-level AGENTS.md is found
    // before we stop; then break so the walk never escapes the repo.
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function projectInstructions(cwd: string, budgetTokens: number, files?: readonly ProjectInstructionFile[]): string | null {
  // WHY: the host supplies one captured startup snapshot; neither the prompt nor
  // the panel may repeat discovery after disk contents have changed.
  if (files) return renderProjectInstructionFiles(files);
  const found = findProjectInstructions(cwd);
  if (!found) return null;
  // The budget bounds the FILE BODY only — the wrapping tag is added after,
  // so a cut can never leave <project-instructions> unterminated. Until
  // 2026-08-10 this was `.slice(0, 20_000)`: characters not tokens, the same
  // for every model, cut at a byte offset, and silent. See fitProjectInstructions.
  const { text: body } = fitProjectInstructions(found.text, budgetTokens, found.name);
  // NOT sanitizing: repo instruction files are trusted-by-design input. The
  // tag is a labeling convention, not a security boundary — a file with a
  // literal </project-instructions> can escape it, and that's acceptable here.
  return `<project-instructions source="${found.name}">\n${body}\n</project-instructions>`;
}

/** One labelled piece of the assembled prompt.
 *
 *  WHY this exists (Destin, review-5 G-2): "i want to be fully transparent about
 *  what models load in with." The panel's System tab shows the prompt in the
 *  pieces it was built from, because one wall of text answers "how much" but not
 *  "what". The labels are the user's vocabulary, not the code's — this is read by
 *  someone who does not write software.
 *
 *  `id` is stable and machine-readable; the panel keys off it (`project` gets its
 *  own tab and is filtered out of System). */
export interface PromptPart { id: 'identity' | 'preset' | 'env' | 'project' | 'doctrine' | 'steering'; label: string; text: string }

/** The pieces `assembleSystemPrompt` joins, in order.
 *
 *  WHY assembleSystemPrompt is defined as the JOIN of this rather than the two
 *  being written side by side: a panel that claims to show the system prompt must
 *  show THE system prompt. Two parallel implementations would drift, silently, and
 *  the drift would be invisible precisely because it lives in the thing meant to
 *  make the prompt visible. Guard: prompt-assembly.test.ts pins the join.
 */
export function assembleSystemPromptParts(i: PromptInputs): PromptPart[] {
  // Tool-less model (profile.supportsTools === false → buildAiTools() returns {}):
  // it runs as plain chat, so telling it to "prefer dedicated tools" or to "call
  // one tool at a time" (the variant overlay) is nonsense guidance for tools it
  // was never given. Drop both. Everything else (identity, preset, env, project
  // instructions) is tool-agnostic and stays. Default true → unchanged behavior.
  const hasTools = i.hasTools !== false;
  const parts: Array<PromptPart | null> = [
    {
      id: 'identity',
      label: 'Who it is',
      // WHY the second sentence (Destin, 2026-09-04): the same prompt serves every
      // model the user can pick, and a model that assumes it is a specific vendor's
      // product answers questions about itself wrongly and reaches for that
      // vendor's conventions.
      text: 'You are the YouCoded assistant, an agentic AI running inside the YouCoded app. You may be running on any model the user chose, cloud or local — Claude, GPT, Grok, Gemini, Qwen, Gemma and others.',
    },
    { id: 'preset', label: i.presetName ? `Its preset — ${i.presetName}` : 'Its preset', text: i.presetBody },
    partOrNull('project', 'Your project instructions', projectInstructions(i.cwd, i.instructionBudgetTokens ?? DEFAULT_INSTRUCTION_BUDGET_TOKENS, i.projectInstructionFiles)),
    {
      id: 'doctrine',
      label: 'How it works',
      // Shared doctrine (prompts/shared-doctrine.ts) replaced the single
      // tool-guidance line on 2026-09-04: how to finish, what to trust, how to
      // write, what the app's envelope messages mean. Composed by capability so a
      // tool-less model still gets the honesty and writing rules, a small local
      // model gets the compact form, and only a parallel-capable model is told to
      // batch. The "Prefer dedicated tools over shell" sentence lives inside it.
      text: sharedDoctrine({
        audience: i.audience ?? 'user',
        notify: hasTools && i.canNotify === true,
        tools: hasTools,
        batching: hasTools && i.supportsParallelToolCalls === true && i.promptVariant !== 'local-small',
        compact: i.promptVariant === 'local-small',
        media: hasTools && i.media === true,
      }),
    },
    // Capability-steering overlay, appended after the doctrine: personality (preset body) and
    // tool-calling steering (variant) are orthogonal axes composed by append. The
    // no-op variants return '' and are dropped by the empty-text filter below,
    // keeping default/anthropic/gpt byte-identical to a call with no variant. A
    // tool-less model skips it entirely (all overlays are tool-calling steering).
    partOrNull('steering', 'Extra steering for this model', hasTools ? variantOverlay(i.promptVariant) : ''),
    // WHY <env> is LAST (2026-09-23): providers reuse cached input only while a
    // new request starts with text they already stored. Its date and git line
    // change between sessions started minutes apart; anywhere earlier, they
    // stopped the next conversation in this folder from reusing the project
    // instructions and doctrine after them. prompt-cache.ts splits at ENV_OPEN
    // so Anthropic can cache everything above it on its own.
    {
      id: 'env',
      label: 'This computer and folder',
      text: [
        ENV_OPEN,
        `Working directory: ${i.cwd}`,
        // WHY (iPhone): process.platform there is "linux" (nodejs-mobile's own answer), which is false for the phone and
        // sent the model after Linux habits. Say what the device really is.
        canRunPrograms() ? `Platform: ${process.platform} (${process.arch})` : 'Platform: iPhone (iOS)',
        // WHY said outright (2026-11-25, iPhone app): the model's habit is to reach for a shell or tell the person to run a
        // command. Updated 2026-11-26: the iPhone now has a built-in shell (the Bash tool), but it is not a computer's, and
        // nobody can install anything, so it still must not tell the person to run commands.
        ...(canRunPrograms() ? [] : ['This device is an iPhone. The Bash tool is a built-in shell (about 80 commands plus git, node, python and network tools; no installs or sudo), and the person using it cannot run commands themselves: do not ask them to. Searching a big folder is faster with the Grep tool.']),
        `Date: ${new Date().toDateString()}`,
        // WHY (iPhone): the git line comes from starting the real `git` program, which an iPhone cannot do, so it would always
        // say "not a repository" — wrong for a folder the built-in git can use. Say nothing rather than something false.
        ...(canRunPrograms() ? [i.gitSnapshot ?? gitSnapshot(i.cwd)] : []),
        `YouCoded version: ${i.appVersion}`,
        '</env>',
      ].join('\n'),
    },
  ];
  // The SAME filter the joined prompt has always applied — a null (no project
  // instructions file) or an empty string (no-op variant) contributes nothing and
  // must not leave a blank part behind, in the prompt OR in the panel.
  return parts.filter((p): p is PromptPart => p !== null && p.text !== '');
}

/** Opening line of the <env> part; prompt-cache.ts finds the stable/volatile
 *  boundary by it, so change it in one place only. */
export const ENV_OPEN = '<env note="snapshot at session start — use tools (Bash, Read) for current state">';

function partOrNull(id: PromptPart['id'], label: string, text: string | null): PromptPart | null {
  return text === null || text === '' ? null : { id, label, text };
}

export function assembleSystemPrompt(i: PromptInputs): string {
  return assembleSystemPromptParts(i).map((p) => p.text).join('\n\n');
}
