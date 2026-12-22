// What a Claude Code session was given, for the "What the assistant was given" panel. Send only what is
// known (files on disk, installed skills, the model). The CLI's system prompt, tools and trimming are
// unseen: leave them null, never recite them from memory.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SessionContext, SkillEntry } from '../shared/types';
import { everyProjectInstructionsPath } from './harness/injection/project-instructions';
import { findProjectInstructions } from './harness/prompt-assembly';
import { scanSkills, scanProjectSkills } from './skill-scanner';

/** `~/.claude/CLAUDE.md` if it exists. Claude Code reads it for every project. */
function userInstructionsPath(): string | null {
  const p = everyProjectInstructionsPath();
  try { return fs.existsSync(p) ? p : null; } catch { return null; }
}

/** Installed and project skills with one entry per name: the file `/name` runs. Your own
 *  `~/.claude/skills` runs over the project's; the project's over an installed one listed bare. */
function reachableSkills(cwd: string | undefined): SkillEntry[] {
  const installed = scanSkills();
  const project = cwd ? scanProjectSkills(cwd) : [];
  const mine = path.join(os.homedir(), '.claude', 'skills');
  const personal = new Set(installed.filter((s) => s.skillDir && path.dirname(s.skillDir) === mine).map((s) => s.id));
  const projects = new Set(project.map((s) => s.id));
  return [
    ...installed.filter((s) => personal.has(s.id) || !projects.has(s.id)),
    ...project.filter((s) => !personal.has(s.id)),
  ];
}

export function buildClaudeCodeContext(cwd: string, modelLabel: string | null): SessionContext {
  // The same walk-up Claude Code documents, so this is the file it reads.
  const project = findProjectInstructions(cwd);
  const user = userInstructionsPath();

  // Installed skills plus the project's `.claude/skills`: what Claude Code can reach.
  const skills = reachableSkills(cwd).map((s) => ({
    id: s.id,
    label: s.displayName || s.id,
    description: s.description,
    // The panel's Global and Project tabs sort on this.
    scope: s.source === 'project' ? 'project' as const : 'global' as const,
  }));

  return {
    assembledBy: 'claude-code',
    modelLabel,
    // Unset: the window depends on the model and the plan, and cannot be checked.
    contextWindowTokens: null,
    systemPrompt: null,
    systemPromptSections: null,
    projectInstructions: project ? { path: project.path, truncated: false, note: null } : null,
    userInstructions: user ? { path: user, truncated: false, note: null } : null,
    userInstructionsPath: everyProjectInstructionsPath(),
    skills,
    skillsOffered: true,
    tools: null,
    // Empty, not unknown: YouCoded drops MCP servers only for the native harness.
    droppedMcpServers: [],
  };
}

/** One instruction file or skill read whole, where YouCoded trimmed nothing. `text` equals `full` so the
 *  panel shows no cut comparison. "unreadable" covers gone, locked or not text, without guessing which. */
export function readWholeContextFile(
  sessions: { getSession(id: string): { cwd: string } | undefined },
  sessionId: string,
  kind: 'project' | 'user' | 'skill',
  id?: string,
): { path: string; text: string; full: string; truncated: boolean } | { error: string } {
  const located = locateContextFile(sessions, sessionId, kind, id);
  if ('error' in located) return located;
  const file = located.path;
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { path: file, text, full: text, truncated: false };
  } catch {
    return { error: 'unreadable' };
  }
}

/** findProjectInstructions' walk without reading or blocking. For a phone: its checks must run before
 *  any file is opened. */
export async function findProjectInstructionsPath(cwd: string): Promise<string | null> {
  const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);
  let dir = cwd;
  while (true) {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) { const p = path.join(dir, name); if (await exists(p)) return p; }
    if (await exists(path.join(dir, '.git'))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Which file it is, apart from reading it: a phone's read is judged against its deny list before any byte is read. */
export function locateContextFile(
  sessions: { getSession(id: string): { cwd: string } | undefined },
  sessionId: string,
  kind: 'project' | 'user' | 'skill',
  id?: string,
): { path: string } | { error: string } {
  let file: string | null = null;
  if (kind === 'user') {
    file = userInstructionsPath();
  } else if (kind === 'project') {
    const cwd = sessions.getSession(sessionId)?.cwd;
    if (!cwd) return { error: 'not-live' };
    file = findProjectInstructions(cwd)?.path ?? null;
  } else if (kind === 'skill') {
    const cwd = sessions.getSession(sessionId)?.cwd;
    const found = reachableSkills(cwd).find((s) => s.id === id);
    // skillDir is where the scanner found it; SKILL.md is the one on-disk layout
    // (skill-catalog.ts owns that fact — this reads the same shape).
    file = found?.skillDir ? path.join(found.skillDir, 'SKILL.md') : null;
  } // any other kind (a phone can send anything) locates nothing
  return file ? { path: file } : { error: 'not-found' };
}
