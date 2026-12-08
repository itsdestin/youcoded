// automation-sessions.ts — the session a Claude automation run saves, so a run cut off by closing the app can
// carry on after a restart (Destin, 2026-12-08: "make a Claude automation carry on after a restart, the same
// way the others do").
//
// WHY it is safe to save: Claude Code writes a session to ~/.claude/projects/<slug of its working folder>/<id>.jsonl.
// A run's working folder is always ~/.youcoded/automations/work/<jobId>, so every run session lands in a folder
// whose name carries isAutomationSlug's marker, and every place that lists ~/.claude/projects skips such folders
// (slug-encoding.ts; guarded by tests/automation-projects-guard.test.ts). A run therefore never becomes a chat.
//
// WHY every delete here is fenced: these functions remove files under the person's real ~/.claude. Each one
// first proves the target is a session inside an automation folder under the projects folder, so a bad id or
// path can only ever do nothing.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ccProjectSlug, isAutomationSlug } from '../slug-encoding';

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSessionId = (s: string): boolean => SESSION_ID_RE.test(s);

/** The folder Claude Code keeps this work folder's sessions in, or null when it would not be an automation
 *  folder (never anything else under the projects folder). */
export function automationProjectDir(projectsDir: string, workDir: string): string | null {
  const slug = ccProjectSlug(workDir);
  if (!isAutomationSlug(slug) || slug.includes('/') || slug.includes('\\')) return null;
  return path.join(projectsDir, slug);
}

/** The session file for one run, or null when the arguments do not name an automation session. */
export function claudeSessionFile(projectsDir: string, workDir: string, sessionId: string): string | null {
  const dir = automationProjectDir(projectsDir, workDir);
  return dir && isSessionId(sessionId) ? path.join(dir, `${sessionId}.jsonl`) : null;
}

/** Delete one run's saved session (its file, and the folder Claude Code keeps beside it). Nothing else. */
export async function removeClaudeSession(projectsDir: string, workDir: string, sessionId: string): Promise<void> {
  const file = claudeSessionFile(projectsDir, workDir, sessionId);
  if (!file) return;
  await fs.rm(file, { force: true }).catch(() => {}); // benign: already gone
  await fs.rm(path.join(path.dirname(file), sessionId), { recursive: true, force: true }).catch(() => {}); // benign: already gone
}

/** Delete every saved session of one automation (it was deleted). The folder holds nothing but its runs. */
export async function removeClaudeJobSessions(projectsDir: string, workDir: string): Promise<void> {
  const dir = automationProjectDir(projectsDir, workDir);
  if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); // benign: already gone
}

/** What a saved Claude run holds, when there is something to continue from: the steps that were asked for but
 *  have no result (the app closed while they ran, or before they began). Null when nothing was saved. */
export async function savedClaudeRun(file: string): Promise<{ cutOff: { tool: string; input: Record<string, unknown> }[] } | null> {
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); } catch { return null; }
  const asked: { id: string; tool: string; input: Record<string, unknown> }[] = [];
  const answered = new Set<string>();
  let began = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: { type?: string; message?: { content?: unknown } };
    try { row = JSON.parse(line); } catch { continue; } // benign: a last line cut off mid-write is left out
    if (row.type === 'user') began = true;
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as Record<string, unknown>[]) {
      if (part?.type === 'tool_use' && typeof part.id === 'string') asked.push({ id: part.id, tool: String(part.name ?? ''), input: (part.input ?? {}) as Record<string, unknown> });
      else if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') answered.add(part.tool_use_id);
    }
  }
  if (!began) return null;
  return { cutOff: asked.filter((a) => !answered.has(a.id)).map(({ tool, input }) => ({ tool, input })) };
}
