// The Resume list with the chats of every paired device in it (owner decks "Chats", rounds one to three). `session:browse` asks this for its final answer.
//
// THE RULE THAT KEEPS EVERYTHING ELSE UNCHANGED: with no facts (the Mesh is off, or this device has no second device) the list comes back as the SAME array it was
// given, untouched, and nothing in this file runs. With facts, rows are copied (the list passed in may be a shared in-flight answer another caller holds).
//
// WHAT IT DOES: a chat this device already has a transcript for keeps its row and gains the facts; a chat only another device has gets a row of its own, built
// from what the mesh knows (title, project, last used), so search, the Projects and Tags filters, sort and "Show complete" treat it like any other row.
import type { PastSession } from '../../shared/types';
import type { MeshChatFact } from '../../shared/mesh-devices-types';
import { defaultProjectFolder } from './transcript-place';
import { meshKindOf, providerOfKind, byKind } from '../../shared/mesh-chat-kind';

/**
 * WHAT A ROW CARRIES, and whether two devices read the same. `same`: equal on every device, with or without the chat's file there (all three kinds; tests/mesh/list-parity.test.ts
 * compares exactly these). Every other entry says why not. A new field of PastSession does not compile until it is placed here.
 *   name            a person's rename, else the app's automatic title, else the first message (mesh/first-message.ts, each kind's own rule)
 *   flags, tags     pin and complete; the records bridge writes them where the file is, a row without one takes them from the facts
 *   note            as above, and filled from the facts where this device's record has none yet
 *   projectPath     the same project, in whatever folder it is on that computer
 */
export const ROW_FIELDS: Record<keyof PastSession, 'same' | 'how the list draws it' | 'about this computer' | 'not sent to other devices'> = {
  name: 'same', flags: 'same', tags: 'same', note: 'same', projectPath: 'same', lastModified: 'same', provider: 'same',
  nameIsFallback: 'how the list draws it', mesh: 'how the list draws it',
  sessionId: 'about this computer', // a chat that moved away and back runs under a second id
  projectSlug: 'about this computer', device: 'about this computer', missingProject: 'about this computer', notSyncedYet: 'about this computer', open: 'about this computer',
  openSessionId: 'about this computer', folderGone: 'about this computer',
  size: 'not sent to other devices', // an estimate without the file
  branch: 'not sent to other devices', created: 'not sent to other devices',
  harnessId: 'not sent to other devices', // a built-in chat's preset
  lastUsedModel: 'not sent to other devices', // a Claude model's name does travel
};

/** A chat this device runs but the mesh has not listed yet (a file the chat feed has not copied): still shown on its own device, so its row says "this device" like the rest. */
const localFact = (s: PastSession): MeshChatFact => ({
  chatId: `${meshKindOf(s.provider)}:${s.sessionId}`, sessionId: s.sessionId, title: s.name, cwd: s.projectPath || null, lastUsedMs: s.lastModified, model: null,
  runtime: meshKindOf(s.provider), device: '', deviceName: '', isThisDevice: true, deviceOnline: true, contents: 'here', bytesHere: s.size, bytesTotal: s.size, heldOn: null,
});

/** Whether a chat is here is the Mesh's answer, never whether a file of it is: it is missing only on the device that runs it, while its lines are still coming (resume writes the file again from what is held). */
export const notHereYet = (f: Pick<MeshChatFact, 'isThisDevice' | 'contents'>): boolean => f.isThisDevice && f.contents !== 'here';

export function mergeMeshRows(rows: PastSession[], facts: MeshChatFact[] | null, openIds?: ReadonlySet<string>): PastSession[] {
  if (!facts) return rows;
  const byId = new Map(facts.map((f) => [f.sessionId, f]));
  // WHY (one chat, one row): a chat taken over onto this device is bound to a file with a FRESH name when it was placed beside an older file of the same chat (moved away and back).
  // The chat's facts belong on the placed file's row; the older file is the same chat's earlier copy and gets no row of its own.
  const older = new Set<string>();
  // WHY the older file is hidden ONLY when the placed file really has a row (review fix): hiding it on the fact alone made a chat vanish from the list
  // whenever the placed file was missing from `rows`; a duplicate-looking row is better than no row.
  // (a file that is open in a tab is left out of the rows; its chat is no less there)
  const listed = new Set([...rows.map((r) => r.sessionId), ...(openIds ?? [])]);
  for (const f of facts) if (f.placedAs) { byId.set(f.placedAs, f); if (listed.has(f.placedAs)) older.add(f.sessionId); }
  // WHY (run 16): every move places a fresh file; the older ones are files of this device's own and showed as chats of their own. They are hidden while the chat itself has a row (its own id's, or its placed file's)
  for (const f of facts) if (f.leftovers && (listed.has(f.sessionId) || (!!f.placedAs && listed.has(f.placedAs)))) for (const id of f.leftovers) if (id !== f.sessionId && id !== f.placedAs) older.add(id);
  const have = new Set<string>();
  // WHY only for a chat with NO file here: pin, complete and tags are written into this device's record when they arrive (mesh-records-bridge.ts), so a row from a file already has them. A chat only
  // another device has no record here: its row takes them from the Mesh. The shared record holds tags as flags (`tag:<id>`), so those become tag ids here and never leak into `flags`.
  const reserved = (f: MeshChatFact): PastSession['flags'] => { const o: NonNullable<PastSession['flags']> = {}; if (f.flags?.priority !== undefined) o.priority = f.flags.priority; if (f.flags?.complete !== undefined) o.complete = f.flags.complete; return o; };
  const tagsOf = (f: MeshChatFact): string[] => Object.entries(f.flags ?? {}).filter(([k, v]) => k.startsWith('tag:') && v).map(([k]) => k.slice(4));
  const out: PastSession[] = rows.filter((s) => !older.has(s.sessionId)).map((row) => { have.add(row.sessionId);
    // (a row made from the chat's saved record alone says "not synced" because it found no file; where the Mesh knows the chat, the Mesh answers instead)
    const known = byId.get(row.sessionId); const { notSyncedYet: noFile, ...bare } = row; const s: PastSession = known ? bare : row;
    const f = known ?? localFact(row);
    // WHY the time is the message's own time (review S4), never when the lines reached this device: a freshly paired device would list every chat as just used. Size is the held bytes scaled by the lines still to come (an estimate: other devices announce lines, not bytes).
    // WHY the figures come from the facts when the chat runs on ANOTHER device (live run 13): this device's own file for it is a leftover (an older, shorter or longer copy), and the row would show different numbers here than on the device that runs it. The row says what Resume
    // would continue (the running device's copy); a chat that runs here keeps the figures of its own file.
    // WHY the title too (live run 14): this device's own list names a chat from its own leftover file (the first message it holds), while the device that runs it showed the title the mesh keeps (the chat's name or the title Claude gave it). One title: the mesh's, when it has one.
    // WHY a chat that runs HERE also takes the shared title when its own name is only the first message it holds (live run 15): the device that runs a chat listed it by its first prompt while every other device showed the shared title,
    // two names for one chat. A saved topic or rename on this device still wins (nameIsFallback is absent then).
    // WHY only a fallback name is replaced, on either kind of row (review S3): a name the person saved on this device is never overridden
    const named = f.title && (s.nameIsFallback || s.name === 'Untitled' || f.titleIsRename) ? { name: f.title } : {};
    const noted = f.note && !s.note ? { note: f.note } : {};
    // WHY the message time too when the chat runs here (live run 15): the device that runs a chat shows the same last-message time it publishes, not a second figure from its own file's reading
    // WHY exactly the mesh's figure, not the larger of it and this file's time (live run 16): the same chat must read the same instant on every device, and this file's time may come from bookkeeping lines written after the last message
    const when = f.isThisDevice && f.lastMessageMs ? { lastModified: f.lastMessageMs } : {};
    const absent = !!known && !!noFile;
    const figures = !f.isThisDevice || absent ? { size: f.bytesTotal ?? (f.bytesHere > 0 ? f.bytesHere : s.size), lastModified: f.lastMessageMs ?? s.lastModified } : {};   // message time, else THIS file's own last time (a row never jumps back when the message time arrives except from the arrival time, which only a row with no file uses)
    return { ...s, ...named, ...noted, ...when, ...figures, ...(absent && notHereYet(f) ? { notSyncedYet: true } : {}), mesh: { ...f, transcriptHere: !absent } }; });
  // the chat is "had" under both names, so a chat only another device runs is not added again beside its placed file
  for (const f of facts) if (f.placedAs && have.has(f.placedAs)) have.add(f.sessionId);
  for (const f of facts) {
    // WHY a chat this device runs and has no row for is skipped ONLY while it is open right now (the Resume list leaves open chats out). Before (live run 12) it was skipped always, so a chat taken over here whose transcript
    // was never written (a takeover before any finished reply) and then closed had no row on the one device it runs on, and nothing else could reach it. Callers that cannot say what is open (no set given) keep the old skip.
    // WHY an empty chat only while its device is on and it has not ended: it is then the one way back to it from another device; afterwards there is nothing to open
    if (have.has(f.sessionId) || (f.empty && (f.over || !f.deviceOnline))) continue;
    const openNow = !openIds || openIds.has(f.sessionId) || (!!f.placedAs && openIds.has(f.placedAs));
    // WHY only when the chat really has no file here (review T5): the service knows which file the chat feed follows; a chat that has a file but is left out of the list for another reason is not brought back as an unopenable row
    if (f.isThisDevice && (openNow || !f.noFileHere)) continue;
    out.push({
      sessionId: f.sessionId, name: f.title ?? 'Untitled',
      projectSlug: defaultProjectFolder(f.runtime, f.cwd) ?? '', projectPath: f.cwd ?? '',
      lastModified: f.lastMessageMs ?? f.lastUsedMs ?? 0, size: f.bytesTotal ?? f.bytesHere,
      provider: providerOfKind(f.runtime),
      // (only a Claude model's name says which provider ran it; the other kinds' providers are not in the Mesh's facts)
      ...(f.model ? byKind(f.runtime, { 'claude-code': { lastUsedModel: { modelId: f.model, providerType: 'claude-code' as const, providerLabel: 'Claude Code' } }, native: {}, antigravity: {} }) : {}),
      ...(f.note ? { note: f.note } : {}),
      ...(f.flags ? { flags: { ...reserved(f) }, ...(tagsOf(f).length ? { tags: tagsOf(f) } : {}) } : {}),
      ...(notHereYet(f) ? { notSyncedYet: true } : {}),
      mesh: { ...f, transcriptHere: false },
    });
  }
  return out;
}
