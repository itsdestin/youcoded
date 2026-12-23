// Shows your titles for sessions Claude messages, instead of Claude Code's codes or socket addresses. Reads
// `~/.claude/sessions/<pid>.json` (never written); shape in docs/cc-dependencies.md.
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface CcSessionFile { name?: string; sessionId?: string; socket?: string; /** from the file's own name */ pid?: number }

/** Cap: a stale folder must not make a lookup unbounded. */
const MAX_FILES = 200;

export async function readCcSessionFiles(dir = path.join(os.homedir(), '.claude', 'sessions')): Promise<CcSessionFile[]> {
  let names: string[];
  try { names = (await fs.promises.readdir(dir)).filter((n) => /^\d+\.json$/.test(n)).slice(0, MAX_FILES); } catch { return []; }
  const out: CcSessionFile[] = [];
  await Promise.all(names.map(async (n) => {
    try {
      const d = JSON.parse(await fs.promises.readFile(path.join(dir, n), 'utf8'));
      if (!d || typeof d !== 'object' || typeof d.sessionId !== 'string') return;
      out.push({
        ...(typeof d.name === 'string' && d.name ? { name: d.name } : {}),
        sessionId: d.sessionId,
        pid: Number(n.slice(0, -5)),
        ...(typeof d.messagingSocketPath === 'string' && d.messagingSocketPath ? { socket: d.messagingSocketPath } : {}),
      });
    } catch { /* benign: a file being rewritten, or not Claude Code's, is skipped; the next read sees it */ }
  }));
  return out;
}

/** Claude Code's address (code or `uds:<socket>`) → your title, for sessions open in YouCoded. */
export function peerTitleMap(files: CcSessionFile[], titleOfConversation: (claudeSessionId: string) => string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    const title = f.sessionId ? titleOfConversation(f.sessionId) : undefined;
    if (!title) continue;
    if (f.name) out[f.name] = title;
    if (f.socket) out[`uds:${f.socket}`] = title;
  }
  return out;
}

/** `sessionIdMap`: desktop id → conversation id. */
export async function loadPeerTitles(
  sessions: Array<{ id: string; name: string; status: string }>,
  sessionIdMap: { get(desktopId: string): string | undefined },
): Promise<Record<string, string>> {
  const titles = new Map<string, string>();
  for (const s of sessions) {
    const claudeId = sessionIdMap.get(s.id);
    if (claudeId && s.status !== 'destroyed' && s.name) titles.set(claudeId, s.name);
  }
  return peerTitleMap(await readCcSessionFiles(), (id) => titles.get(id));
}

/** A last-known copy for the held-message card, which is built synchronously; `warm()` refreshes it within the
 *  card's 350 ms debounce. */
export function createPeerTitleCache(load: () => Promise<Record<string, string>>, now: () => number = Date.now) {
  let map: Record<string, string> = {};
  let at = 0;
  let inFlight: Promise<void> | null = null;
  return {
    get: (code: string): string | undefined => map[code],
    warm(): void {
      if (inFlight || now() - at < 5_000) return;
      inFlight = load().then((m) => { map = m; at = now(); }).catch(() => {}).finally(() => { inFlight = null; }); // benign: a failed read keeps the last titles; cards show codes until the next
    },
  };
}
