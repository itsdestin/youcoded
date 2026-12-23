// Made-up homes holding every kind of file that belongs to a chat (helpers, saved long results, to-do lists, plans), for the side-files tests.
import fs from 'node:fs';
import path from 'node:path';
import { tmp } from './helpers';
import type { ChatRoot } from '../../src/main/mesh/chat-feed';

export const CC_ID = '5d2c7a10-1b3e-4c88-8a41-9e0f6b2d3c71';
export const CC_CHAT = `claude-code:${CC_ID}`;
export const NATIVE_CHAT = 'native:parent-1';
export const PROJECT = '-synthetic-project';

export interface Home { dir: string; claude: string; projects: string; sessions: string; roots: ChatRoot[] }
export function home(): Home {
  const dir = tmp('side-home-'); const claude = path.join(dir, '.claude'); const projects = path.join(claude, 'projects'); const sessions = path.join(dir, '.youcoded', 'sessions');
  fs.mkdirSync(projects, { recursive: true }); fs.mkdirSync(sessions, { recursive: true });
  return { dir, claude, projects, sessions, roots: [{ runtime: 'claude-code', dir: projects }, { runtime: 'native', dir: sessions }] };
}
export function put(base: string, rel: string, body: string | Buffer): string { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; }

export function claudeChat(h: Home): void {
  put(h.projects, `${PROJECT}/${CC_ID}.jsonl`, `{"type":"user","message":{"content":"plan at ${h.claude}/plans/quiet-fox.md and ${h.claude}/plans/gone.md"}}\n`);
  const side = `${PROJECT}/${CC_ID}`;
  put(h.projects, `${side}/subagents/agent-a1.jsonl`, '{"a":1}\n');
  put(h.projects, `${side}/subagents/agent-a1.meta.json`, '{"agentType":"x"}');
  put(h.projects, `${side}/subagents/workflows/wf_1/journal.jsonl`, '{"j":1}\n');
  put(h.projects, `${side}/subagents/workflows/wf_1/agent-b2.jsonl`, '{"b":2}\n');
  put(h.projects, `${side}/workflows/wf_1.json`, '{"run":1}');
  put(h.projects, `${side}/tool-results/toolu_01.txt`, 'long result');
  put(h.projects, `${side}/something-new/kept.bin`, 'unknown subfolder');
  // never part of a chat: hidden files and links
  put(h.projects, `${side}/tool-results/.hidden`, 'x');
  put(h.projects, `${side}/tool-results/has space.txt`, 'x');
  fs.symlinkSync(path.join(h.dir, '.claude'), path.join(h.projects, side, 'tool-results', 'link'));
  // a second side folder under another project folder (it happens)
  put(h.projects, `-elsewhere/${CC_ID}/tool-results/toolu_02.txt`, 'from elsewhere');
  put(h.claude, `tasks/${CC_ID}/1.json`, '{"id":"1","status":"pending"}');
  put(h.claude, `tasks/${CC_ID}/.highwatermark`, '1');
  put(h.claude, `tasks/${CC_ID}/.lock`, '');
  put(h.claude, 'plans/quiet-fox.md', '# plan');
  put(h.claude, 'plans/not-named.md', '# someone else');
}

export const header = (id: string, cwd: string, parent?: string): string => `${JSON.stringify({ v: 1, sessionId: id, harnessId: 'h', binding: {}, cwd, createdAt: 1, ...(parent ? { parentSessionId: parent, sessionKind: 'specialist' } : {}) })}\n`;
export function nativeChat(h: Home): void {
  const cwd = '/synthetic/project'; const sub = '/synthetic/project/sub';
  put(h.sessions, `${PROJECT}/parent-1.jsonl`, header('parent-1', cwd) + '{"type":"user-message"}\n');
  const rec = (childId: string, workDir: string): unknown => ({ childId, workDir, reportPath: path.join(h.sessions, PROJECT, 'specialist-reports', `${childId}.report.md`) });
  put(h.sessions, `${PROJECT}/parent-1.delegations.json`, JSON.stringify({ v: 1, delegations: [rec('child-1', cwd), rec('child-2', sub), rec('../escape', cwd)] }));
  put(h.sessions, `${PROJECT}/parent-1.shells.json`, '{"v":1,"runs":[]}');
  put(h.sessions, `${PROJECT}/child-1.jsonl`, header('child-1', cwd, 'parent-1') + '{"c":1}\n');
  put(h.sessions, `${PROJECT}/child-1.delegations.json`, JSON.stringify({ v: 1, delegations: [rec('grandchild', cwd)] }));
  put(h.sessions, `${PROJECT}/grandchild.jsonl`, header('grandchild', cwd, 'child-1') + '{"g":1}\n');
  put(h.sessions, `-synthetic-project-sub/child-2.jsonl`, header('child-2', sub, 'parent-1') + '{"c":2}\n');
  put(h.sessions, `-synthetic-project-sub/child-2.shells.json`, '{"v":1,"runs":[]}');
  put(h.sessions, `${PROJECT}/specialist-reports/child-1.report.md`, 'report');
  put(h.sessions, `${PROJECT}/stranger.jsonl`, header('stranger', cwd));
}

/** Whether this device still lacks some of a chat's side files, from what it noted. */
export async function stateOf(s: { noted(chat: string): Promise<{ owes?: string[]; missing: { files: number }; unread?: number; from: string | null; diskLow?: boolean } | null> }, chat: string): Promise<{ state: 'here' | 'missing'; from: string | null; diskLow: boolean }> {
  const n = await s.noted(chat);
  const lacks = !!n && (!!n.owes?.length || n.missing.files > 0 || !!n.unread);
  return { state: lacks ? 'missing' : 'here', from: lacks ? n.owes?.[0] ?? n.from : null, diskLow: !!n?.diskLow };
}

/** Let the clock move on by `ms`: two versions of a file are told apart by when they were kept. */
export async function clockPasses(ms = 1): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) await new Promise<void>((r) => setImmediate(r));
}
