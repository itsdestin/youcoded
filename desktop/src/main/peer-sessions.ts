// peer-sessions.ts — your titles for the Claude Code sessions Claude messages or is messaged by.
//
// WHY (Destin, 2026-12-08, deck cc-workflows-messaging A-7 "Your titles"): Claude Code names each running session by a
// folder-plus-letters code ("youcoded-dev-eb") or a socket address ("uds:/run/user/1000/cc-socks/9302.sock"), and the
// chat showed those codes. Claude Code writes a small file per running session, `~/.claude/sessions/<pid>.json`, holding
// its code (`name`), its conversation id (`sessionId`) and its socket (`messagingSocketPath`). The app already knows which
// of its sessions runs which conversation, so code → conversation → your title. Read only; never written. Sessions not
// open in YouCoded are left out and keep their code. Shape measured on Claude Code 2.1.339 (docs/cc-dependencies.md).
import fs from 'fs';
import os from 'os';
import path from 'path';

/** One running Claude Code session as its file describes it. */
export interface CcSessionFile { name?: string; sessionId?: string; socket?: string }

/** Most files read per lookup: a machine runs a few dozen sessions; a stale folder must not make this unbounded. */
const MAX_FILES = 200;

/** Reads every `<pid>.json` in Claude Code's sessions folder (async: perf rule 1). Missing folder or bad files are skipped. */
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
        ...(typeof d.messagingSocketPath === 'string' && d.messagingSocketPath ? { socket: d.messagingSocketPath } : {}),
      });
    } catch { /* benign: a file being rewritten, or not Claude Code's, is skipped; the next read sees it */ }
  }));
  return out;
}

/**
 * The address Claude Code uses for a session (its code, or `uds:<socket>`) → your title for it, for every session that is
 * open in YouCoded. `titleOfConversation` answers the app's title for a Claude Code conversation id, or undefined.
 */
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

/** Your titles keyed by Claude Code's addresses, from the app's live sessions (`sessionIdMap`: desktop id → conversation id). */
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

/**
 * A last-known copy for a reader that must answer at once (the held-message card is built synchronously on the screen
 * reader's timer). `warm()` refreshes it in the background; the card's 350 ms debounce is the window it has to land.
 */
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
