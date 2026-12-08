// "Continue in a new chat" (owner deck 17, R-1): a chat that refuses new lines because newer lines of its own are missing (the writer's gate: this device's own record says it signed more
// lines than its store holds, and no device that is on has them) is carried on as a NEW chat that holds every line this device still has. The old chat stays listed, frozen and readable;
// if the missing lines ever arrive they still land in the OLD chat (the replicator's own refill, untouched here).
//
// WHAT IT DOES, in order (a journal on disk says which step is done, so a kill at any point is finished at the next start and never makes two new chats):
//   1. journal: the old chat, the new chat's id, the source and how many lines/bytes are copied. From the moment it exists the old chat is FROZEN: the chat feed copies nothing more of the
//      old chat's file (its growth would otherwise be copied into the old chat after a late refill, and the same lines would live in two chats);
//   2. the new chat's transcript is written whole (transcript-place.ts) beside the old chat's file: the chat feed then finds it like any chat (a new root version, this device the host);
//   3. the journal is marked placed.
// WHICH LINES: the app's own file for the old chat when this device has one (it holds what the user last saw, a superset of the store's copy in every case this exists for); otherwise the store's copy.
// THE ID INSIDE THE LINES: the copy carries the NEW chat's id in each line's top-level `sessionId`, as Claude Code's own fork does (transcript-place.ts `rewriteSessionId` states the evidence). The two chats
// are therefore different chats in every way the mesh compares them (different chat id, different chain seed, separate claims): they can never be taken for copies of one chat.
import * as nodePath from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { ChatRootLike } from './transcript-place';
import { defaultProjectFolder, findChatFile, placeTranscript, readFileLines, rewritingWriter, RewriteRefused, splitChatId } from './transcript-place';
import { mkdirDurable, writeFileAtomic, type Fs } from './store/fsio';
import { scanChain } from './switchover/chainscan';

const BATCH = 2000;
const hash16 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 40);

interface Journal { v: 1; old: string; newChat: string; source: 'file' | 'store'; lines: number; bytes: number; sourceFile: string | null; stage: 'begun' | 'placed'; dest: string }

export interface NewChatDeps {
  fs: Fs;
  /** `<mesh>/new-chat`: one small journal per continued chat. Created on first use only. */
  dir: string;
  self: Buffer;
  roots: ChatRootLike[];
  rep: Pick<Replicator, 'versions' | 'describe' | 'localId' | 'status'>;
  store: Pick<ChatStore, 'head' | 'read' | 'summary'>;
  /** Where the chat feed reads the old chat's file from (null: it has none here). */
  feedPath: (chat: string) => string | null;
  /** A new chat id (test seam; default: a random UUID). */
  newId?: () => string;
}
export type NewChatResult =
  | { outcome: 'started'; newChat: string; file: string; lines: number; resumed: boolean }
  | { outcome: 'refused'; why: 'unknown-chat' | 'not-missing-lines' | 'no-folder' | 'bad-chat-id' | 'line-cannot-be-copied' | 'cannot-complete' };

const oldIdOf = (j: Journal): string => j.old.slice(j.old.indexOf(':') + 1);
const newIdOf = (j: Journal): string => j.newChat.slice(j.newChat.indexOf(':') + 1);
const journalPath = (d: NewChatDeps, chat: string): string => nodePath.join(d.dir, `${hash16(chat)}.json`);

/** Every chat that was continued in a new chat: the old chat (frozen) and the new one. Read at start; the feed's `isFrozen` and the screens use it. */
export async function loadContinued(fs: Fs, dir: string): Promise<Map<string, { newChat: string; stage: 'begun' | 'placed' }>> {
  const out = new Map<string, { newChat: string; stage: 'begun' | 'placed' }>();
  for (const name of await fs.readdir(dir)) {
    if (!/^[0-9a-f]{40}\.json$/.test(name)) continue;
    const raw = await fs.readFile(nodePath.join(dir, name)); if (!raw) continue;
    const j = parseJournal(raw);
    if (j) out.set(j.old, { newChat: j.newChat, stage: j.stage });
  }
  return out;
}
function parseJournal(raw: Buffer): Journal | null {
  try {
    const j = JSON.parse(raw.toString('utf8')) as Journal;
    if (j.v !== 1 || typeof j.old !== 'string' || typeof j.newChat !== 'string' || !Number.isSafeInteger(j.lines) || !Number.isSafeInteger(j.bytes) || (j.stage !== 'begun' && j.stage !== 'placed') || typeof j.dest !== 'string') return null;
    return j;
  } catch { return null; /* benign: a damaged journal is treated as absent; the chat is then simply not frozen and the person can ask again (nothing was written under it: the journal is the first step) */ }
}

/** Read every line the copy would write and let `rewritingWriter` look at each one, writing nothing. Throws `RewriteRefused` (or the source's own error) if any line cannot be copied. */
async function dryPass(d: NewChatDeps, j: Pick<Journal, 'source' | 'sourceFile' | 'bytes' | 'lines' | 'old' | 'newChat'>, local: Buffer | null): Promise<void> {
  const rw = rewritingWriter(async () => undefined, oldIdOf(j as Journal), newIdOf(j as Journal));
  if (j.source === 'file') await readFileLines(j.sourceFile as string, j.bytes, (b) => rw.write(b));
  else for (let from = 0; from < j.lines; from += BATCH) {
    const got = await d.store.read(local as Buffer, 0, from, Math.min(j.lines, from + BATCH));
    if (got === 'evicted') throw new Error('the old chat lines are not on this device (evicted)');
    await rw.write(Buffer.concat(got));
  }
  await rw.end();
}

/** Take a begun journal back: the chat is unfrozen and no new chat is listed. Used when the copy can never be made. */
async function rollBack(d: NewChatDeps, j: Journal): Promise<void> {
  // DESTRUCTIVE-OK(our-own-journal): the journal of a copy that cannot be made; nothing else refers to it, and the old chat was never changed
  await d.fs.unlink(journalPath(d, j.old));
  await d.fs.fsyncDir(d.dir);
}

/** Finish what a journal says is begun (called by the person's action and again at every start). Idempotent. */
async function carryOut(d: NewChatDeps, j: Journal): Promise<void> {
  if (j.stage === 'placed') return;
  // WHY an existing destination is taken as placed: the file is moved into place whole in one rename, so a file there IS the whole copy (the app may already be using it)
  if (!(await d.fs.exists(j.dest))) {
    if (j.source === 'file') {
      const file = j.sourceFile as string;
      // the old file must still start with exactly what the journal counted (it only ever grows); otherwise the copy stops, loudly, and nothing half-written exists
      const probe = await scanChain(file, j.old);
      if (probe.bytes < j.bytes || probe.lines < j.lines) throw new Error('the old chat file is shorter than when the new chat was started; nothing was copied');
      await placeTranscript(d.fs, j.dest, async (write) => { const rw = rewritingWriter(write, oldIdOf(j), newIdOf(j)); await readFileLines(file, j.bytes, (b) => rw.write(b)); await rw.end(); });
    } else {
      const wire = d.rep.versions().find((w) => { const x = d.rep.describe(w); return x?.chatId === j.old && x.writer.equals(d.self); });
      if (!wire) throw new Error('this device\'s copy of the old chat is not set up');
      const local = await d.rep.localId(wire);
      await placeTranscript(d.fs, j.dest, async (write) => {
        const rw = rewritingWriter(write, oldIdOf(j), newIdOf(j));
        for (let from = 0; from < j.lines; from += BATCH) {
          const got = await d.store.read(local, 0, from, Math.min(j.lines, from + BATCH));
          if (got === 'evicted') throw new Error('the old chat lines are not on this device (evicted)');
          await rw.write(Buffer.concat(got));
        }
        await rw.end();
      });
    }
  }
  await writeFileAtomic(d.fs, journalPath(d, j.old), Buffer.from(JSON.stringify({ ...j, stage: 'placed' })));
}

// WHY one run per chat at a time (in this process): the start-up finishing a begun copy and the person's button (or a double click) both call this. Two runs at once either each made their own new
// chat (no journal yet) or swept away each other's half-written temporary file so the rename failed with ENOENT (a kill-and-restart test saw exactly that once). A second ask joins the run in progress
// and gets its answer; asking again AFTER it finished works as before (the journal makes it the same chat). Keyed by the journal's path, so two different devices' folders never wait on each other.
const running = new Map<string, Promise<NewChatResult>>();
export function continueInNewChat(d: NewChatDeps, chat: string): Promise<NewChatResult> {
  const key = journalPath(d, chat);
  const mine = running.get(key); if (mine) return mine;
  const run = continueInNewChatOnce(d, chat).finally(() => { running.delete(key); });
  running.set(key, run);
  return run;
}
async function continueInNewChatOnce(d: NewChatDeps, chat: string): Promise<NewChatResult> {
  const parts = splitChatId(chat); if (!parts) return { outcome: 'refused', why: 'bad-chat-id' };
  // asked again (or finished after a kill): the one new chat is the same one
  const have = await d.fs.readFile(journalPath(d, chat));
  const prior = have ? parseJournal(have) : null;
  if (prior) {
    try { await carryOut(d, prior); }
    catch (e) {
      // WHY rolled back: a copy that can never be finished (a line that cannot be copied exactly, a source that shrank) must not leave the old chat frozen and a new chat listed that does not exist
      if (e instanceof RewriteRefused || (e instanceof Error && /shorter than when the new chat was started/.test(e.message))) { await rollBack(d, prior); return { outcome: 'refused', why: 'cannot-complete' }; }
      throw e;
    }
    return { outcome: 'started', newChat: prior.newChat, file: prior.dest, lines: prior.lines, resumed: true };
  }
  // the version this device wrote, and whether it is refusing for the named reason
  const mine = d.rep.versions().filter((w) => { const x = d.rep.describe(w); return x?.chatId === chat && x.writer.equals(d.self); });
  if (mine.length === 0) return { outcome: 'refused', why: 'unknown-chat' };
  let wire: Buffer | null = null;
  for (const w of mine) { const st = await d.rep.status(w); if (/^(own-newer-lines-missing|behind-own-signed-head)/.test(st.reason ?? '')) { wire = w; break; } }
  if (!wire) return { outcome: 'refused', why: 'not-missing-lines' };
  const local = await d.rep.localId(wire); const head = await d.store.head(local);
  // the source: the app's own file when it holds at least what the store does, else the store's copy
  const file = d.feedPath(chat) ?? (await findChatFile(d.fs, d.roots, chat));
  let source: Journal['source'] = 'store'; let lines = head.lines; let bytes = 0;
  if (file) { try { const p = await scanChain(file, chat); if (p.lines >= head.lines) { source = 'file'; lines = p.lines; bytes = p.bytes; } } catch { /* benign: an unreadable file is not a source; the store's copy is used */ } }
  const newChat = `${parts.runtime}:${(d.newId ?? randomUUID)()}`; const np = splitChatId(newChat);
  if (!np) return { outcome: 'refused', why: 'bad-chat-id' };
  const root = d.roots.find((r) => r.runtime === parts.runtime);
  const folder = file ? nodePath.basename(nodePath.dirname(file)) : defaultProjectFolder(parts.runtime, (await d.store.summary(local)).cwd);
  if (!root || !folder) return { outcome: 'refused', why: 'no-folder' };
  const j: Journal = { v: 1, old: chat, newChat, source, lines, bytes, sourceFile: source === 'file' ? file : null, stage: 'begun', dest: nodePath.join(root.dir, folder, `${np.id}.jsonl`) };
  // WHY every line is checked BEFORE the journal exists: the journal freezes the old chat. A line that cannot be copied exactly is a refusal by name that changes nothing (no freeze, no journal, no file).
  try { await dryPass(d, j, local); }
  catch (e) { if (e instanceof RewriteRefused) return { outcome: 'refused', why: 'line-cannot-be-copied' }; throw e; }
  await mkdirDurable(d.fs, d.dir);
  await writeFileAtomic(d.fs, journalPath(d, chat), Buffer.from(JSON.stringify(j)));
  await carryOut(d, j);
  return { outcome: 'started', newChat, file: j.dest, lines, resumed: false };
}
