/**
 * A Claude automation's saved session lives in ~/.claude/projects/<slug>, next to the person's real chats, and
 * must NEVER show up as one: not in the chat list, Resume, chat search, or anywhere else that lists that folder.
 * Every place that lists it skips those folders through ONE helper, isAutomationSlug (slug-encoding.ts).
 *
 * Two halves: (1) the two big listers are run against a folder holding a chat and an automation session, and
 * only the chat comes out; (2) a source scan fails when ANY file under src/main lists the projects folder
 * without using the helper, so a new reader cannot forget it.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listPastSessions } from '../src/main/session-browser';
import { reconcile } from '../src/main/conversations/reconciler';

const FX = path.join(__dirname, 'fixtures', 'chatsearch');
const CHAT = '-home-destin-youcoded';
const RUN = '-home-destin--youcoded-automations-work-job1';
const ID = 'a3f2aaaa-0000-4000-8000-000000000000';
const ID2 = 'b3f2bbbb-0000-4000-8000-000000000000';

function tree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-guard-'));
  for (const [slug, id] of [[CHAT, ID], [RUN, ID2]] as const) {
    fs.mkdirSync(path.join(dir, slug), { recursive: true });
    fs.copyFileSync(path.join(FX, 'claude-session.jsonl'), path.join(dir, slug, `${id}.jsonl`));
  }
  return dir;
}

describe('an automation run is never listed as a chat', () => {
  it('Resume (listPastSessions) lists the chat and not the run', async () => {
    const dir = tree();
    expect(fs.existsSync(path.join(dir, RUN, `${ID2}.jsonl`))).toBe(true); // positive control
    const sessions = await listPastSessions(undefined, [], dir);
    expect(sessions.map((s) => s.sessionId)).toEqual([ID]);
  });

  it('the chat-list reconciler records the chat and not the run', async () => {
    const dir = tree();
    const topics = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-guard-topics-'));
    const recorded: string[] = [];
    const store = { list: async () => [], upsert: async (rec: { id: string }) => { recorded.push(rec.id); return rec; } } as unknown as Parameters<typeof reconcile>[0]['store'];
    await reconcile({ projectsDir: dir, topicsDir: topics, store, device: 'test', mirror: () => {} });
    expect(recorded).toEqual([ID]);
  });
});

/** Files that list the projects folder but do not need the filter, each with the reason. */
const NOT_LISTERS: Record<string, string> = {
  'conversations/slug-repair.ts': 'visits only the folders of the person\'s known project folders, by name, never every entry',
  'ipc-handlers.ts': 'its readdir lists ~/.claude itself (not projects); the transcript lookup goes through findTranscriptSlug, which filters',
  'project-context.ts': 'reads the memory folder of ONE named project, never lists the projects folder',
  'usage-claude-scan.ts': 'adds up tokens for the Usage view and lists no chats; an automation run spends like any other, so leaving it out would under-count',
  'sync-spaces/import-project.ts': 'renames the folder of ONE project the person is moving, by its own slug',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|js)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

describe('source scan: whoever lists ~/.claude/projects skips automation folders', () => {
  const main = path.join(__dirname, '..', 'src', 'main');
  // Names this codebase uses for "the Claude Code projects folder".
  const mentionsProjects = /(['"]\.claude['"]\s*,\s*['"]projects['"]|path\.join\([^)]*(claudeDir|CLAUDE_DIR)[^)]*['"]projects['"]|PROJECTS_DIR|CLAUDE_PROJECTS|\bprojectsDir\b)/;
  const lists = /readdir(Sync)?\s*\(/;

  it('every file that lists it uses isAutomationSlug (or is excused below, with a reason)', () => {
    const offenders: string[] = [];
    for (const file of walk(main)) {
      const rel = path.relative(main, file).split(path.sep).join('/');
      if (rel.startsWith('automations/')) continue; // the automations code writes its own folders; it lists nothing here
      const text = fs.readFileSync(file, 'utf8');
      if (!mentionsProjects.test(text) || !lists.test(text)) continue;
      if (rel in NOT_LISTERS) continue;
      if (!text.includes('isAutomationSlug')) offenders.push(rel);
    }
    expect(offenders, 'these files list the Claude projects folder without skipping automation runs; filter with isAutomationSlug (slug-encoding.ts)').toEqual([]);
  });

  it('every single place that lists it filters, not just one of several in the same file', () => {
    // WHY per listing: a file with two listings and one filter would pass the whole-file check above. Each
    // readdir whose neighbourhood names the projects folder must be followed, shortly after, by a filter call.
    const offenders: string[] = [];
    for (const file of walk(main)) {
      const rel = path.relative(main, file).split(path.sep).join('/');
      if (rel.startsWith('automations/') || rel in NOT_LISTERS) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!mentionsProjects.test(text)) continue;
      const re = /readdir(Sync)?\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        const before = text.slice(Math.max(0, m.index - 500), m.index + 120);
        if (!mentionsProjects.test(before)) continue; // a listing of something else
        // A listing INSIDE one project folder (its transcript files) comes after that folder was already filtered.
        if (/^readdir(Sync)?\s*\(\s*(dir|slugDir)\b/.test(text.slice(m.index, m.index + 40))) continue;
        const after = text.slice(m.index, m.index + 1400);
        if (!after.includes('isAutomationSlug(')) offenders.push(`${rel}:${text.slice(0, m.index).split('\n').length}`);
      }
    }
    expect(offenders, 'a listing of the Claude projects folder with no isAutomationSlug( filter after it').toEqual([]);
  });

  it('the per-listing check really catches a file that filters only one of two listings (self-test)', () => {
    const two = "const projectsDir = x;\nreaddirSync(projectsDir).filter((s) => !isAutomationSlug(s));\n" + 'x'.repeat(2000) + "\nreaddirSync(projectsDir);\n";
    const re = /readdir(Sync)?\s*\(/g;
    let bad = 0; let m: RegExpExecArray | null;
    while ((m = re.exec(two))) { const before = two.slice(Math.max(0, m.index - 500), m.index + 120); if (mentionsProjects.test(before) && !two.slice(m.index, m.index + 1400).includes('isAutomationSlug(')) bad++; }
    expect(bad).toBe(1);
  });

  it('every excused file still exists (a stale excuse hides a gap)', () => {
    for (const rel of Object.keys(NOT_LISTERS)) expect(fs.existsSync(path.join(main, rel)), rel).toBe(true);
  });
});
