// Helpers for the switch-over tests: synthetic "device" data folders shaped like today's app data (original chat files, today's sync copy). Synthetic text only; temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { cc, native, nl } from '../../src/main/mesh/store/fixtures';
import { deviceFolders } from '../../src/main/mesh/switchover/inventory';

export { deviceFolders };

/** One exchange of a Claude Code chat (user, tool use, tool result, answer, end of turn). `tag` keeps different chats' lines different. */
export function ccExchange(tag: string, n: number, sessionId = 'sess'): Buffer[] {
  return [cc.user(`${tag} question ${n}`, { sessionId }), cc.block(`${tag}-m${n}a`, 'tool_use', 'tool_use', { sessionId }), cc.toolResult(), cc.block(`${tag}-m${n}b`, 'end_turn', 'text', { sessionId }), cc.turnDuration()];
}
export function ccChat(tag: string, exchanges: number): Buffer[] { const out: Buffer[] = []; for (let i = 1; i <= exchanges; i++) out.push(...ccExchange(tag, i)); return out; }
export function nativeChat(extraTurns = 1): Buffer[] { const out = [native.header(), native.user('q'), native.text('a'), native.complete()]; for (let i = 0; i < extraTurns; i++) out.push(native.user(`q${i}`), native.text(`a${i}`), native.complete()); return out; }
export const bookkeepingLine = (): Buffer => nl({ type: 'last-prompt', note: 'bookkeeping only' });

export function write(file: string, lines: Buffer[]): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.concat(lines)); }

export interface Home { home: string; folders: ReturnType<typeof deviceFolders> }
export function homeIn(dir: string): Home { fs.mkdirSync(dir, { recursive: true }); return { home: dir, folders: deviceFolders(dir) }; }

/** An original Claude Code chat file: `<home>/.claude/projects/<project>/<id>.jsonl`. */
export function putCc(h: Home, id: string, lines: Buffer[], project = '-synthetic-project'): string { const f = path.join(h.folders.claudeProjectsDir!, project, `${id}.jsonl`); write(f, lines); return f; }
export function putNative(h: Home, id: string, lines: Buffer[], project = '-synthetic-project'): string { const f = path.join(h.folders.nativeSessionsDir!, project, `${id}.jsonl`); write(f, lines); return f; }
/** Today's sync copy: `Conversations/claude/transcripts/<project>/<id>.jsonl` (and a record file). */
export function putMirror(h: Home, id: string, lines: Buffer[], project = 'project', provider: 'claude' | 'native' = 'claude'): string {
  const f = path.join(h.folders.oldSyncConversationsDir!, provider, 'transcripts', project, `${id}.jsonl`); write(f, lines); return f;
}
export function putRecord(h: Home, id: string, provider: 'claude' | 'native' = 'claude'): void {
  const f = path.join(h.folders.oldSyncConversationsDir!, provider, `${id}.json`); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ schema: 1, id, provider, projectName: 'project', originalPath: '/synthetic/project', title: 'Synthetic', lastActive: '2026-01-01T00:00:00.000Z', device: 'synthetic-host', flags: {}, transcriptRef: `${provider}/transcripts/project/${id}.jsonl`, createdAt: '2026-01-01T00:00:00.000Z', note: '', noteUpdatedAt: '2026-01-01T00:00:00.000Z' }));
}

/** Every file below a folder with its size and mtime, to prove a tool changed nothing. */
export function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { const s = fs.statSync(f); out.push(`${path.relative(dir, f)}:${s.size}:${s.mtimeMs}`); } } };
  walk(dir);
  return out.sort().join('\n');
}
