// Shared setup for the saved-chat-folder repair tests: a throwaway "home" with one
// saved project folder, the three places a chat file can be wrongly filed, a real
// conversation store, and a quarantine. Real files, real store, no fs mocking.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ccProjectSlug, nativeStoreSlug } from '../../src/main/slug-encoding';
import { createConversationStore } from '../../src/main/conversations/conversation-store';
import { Quarantine } from '../../src/main/conversations/slug-repair';

/** One transcript line: a message with an id and (optionally) the folder it ran in. */
export const line = (uuid: string, cwd?: string) => JSON.stringify({ type: 'user', uuid, cwd, message: {} }) + '\n';

const worlds: string[] = [];
export function removeWorlds(): void {
  for (const w of worlds.splice(0)) fs.rmSync(w, { recursive: true, force: true });
}

export function makeWorld() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-chat-'));
  worlds.push(home);
  // Characters that the two slug rules encode differently, so an "orphan" folder exists.
  const P = path.join(home, 'My Proj, & Stuff');
  fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(path.join(home, '.youcoded'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects');
  const homeSlugDir = path.join(projectsDir, ccProjectSlug(home));
  const correctDir = path.join(projectsDir, ccProjectSlug(P));
  const orphanDir = path.join(projectsDir, nativeStoreSlug(P));
  fs.mkdirSync(correctDir, { recursive: true });
  const spaceRoot = path.join(home, 'Conversations');
  const lane = path.join(spaceRoot, 'claude', 'transcripts');
  fs.mkdirSync(lane, { recursive: true });
  const store = createConversationStore(spaceRoot);
  const quarantine = new Quarantine(home);
  const stateFile = path.join(home, '.youcoded', 'state.json');
  const bucket = path.basename(P);
  const opts = { projectsDir, homeDir: home, knownFolders: [P], quarantine, store, spaceRoot };
  const aged = new Date(Date.now() - 60 * 60 * 1000); // an hour old: not "live"

  /** Write a file (making folders). Fresh mtime = a chat that is open right now. */
  const put = (file: string, content: string, live = false) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (!live) fs.utimesSync(file, aged, aged);
    return file;
  };
  const read = (file: string) => fs.readFileSync(file, 'utf8');
  const quarantined = (file: string) => path.join(quarantine.dir, path.relative(home, file));
  const decisions = () => {
    try { return read(path.join(quarantine.dir, 'decisions.log')); } catch { return ''; }
  };
  const state = () => JSON.parse(read(stateFile)) as { deferred: Record<string, number>; surfacedForks: Array<{ id: string; paths: string[] }> };
  const record = (id: string, projectName: string, originalPath: string) =>
    store.upsert({ id, provider: 'claude', projectName, originalPath, transcriptRef: `claude/transcripts/${projectName}/${id}.jsonl` });
  /** Every file below a folder (decisions.log included). */
  const filesUnder = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .flatMap(e => e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  };
  return { home, P, projectsDir, homeSlugDir, correctDir, orphanDir, spaceRoot, lane, store, quarantine, stateFile, bucket, opts, put, read, quarantined, decisions, state, record, filesUnder };
}
export type World = ReturnType<typeof makeWorld>;
