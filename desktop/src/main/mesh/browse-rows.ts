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

/** A chat this device runs but the mesh has not listed yet (a file the chat feed has not copied): still shown on its own device, so its row says "this device" like the rest. */
const localFact = (s: PastSession): MeshChatFact => ({
  chatId: `${s.provider === 'native' ? 'native' : 'claude-code'}:${s.sessionId}`, sessionId: s.sessionId, title: s.name, cwd: s.projectPath || null, lastUsedMs: s.lastModified, model: null,
  runtime: s.provider === 'native' ? 'native' : 'claude-code', device: '', deviceName: '', isThisDevice: true, deviceOnline: true, contents: 'here', bytesHere: s.size, bytesTotal: s.size, heldOn: null,
});

export function mergeMeshRows(rows: PastSession[], facts: MeshChatFact[] | null): PastSession[] {
  if (!facts) return rows;
  const byId = new Map(facts.map((f) => [f.sessionId, f]));
  const have = new Set<string>();
  const out: PastSession[] = rows.map((s) => { have.add(s.sessionId); return { ...s, mesh: { ...(byId.get(s.sessionId) ?? localFact(s)), transcriptHere: true } }; });
  for (const f of facts) {
    // WHY a chat this device runs and has no row for is skipped: it is open right now (the Resume list leaves open chats out), or it has no transcript yet.
    if (have.has(f.sessionId) || f.isThisDevice) continue;
    out.push({
      sessionId: f.sessionId, name: f.title ?? 'Untitled',
      projectSlug: defaultProjectFolder(f.runtime, f.cwd) ?? '', projectPath: f.cwd ?? '',
      lastModified: f.lastUsedMs ?? 0, size: f.bytesTotal ?? f.bytesHere,
      provider: f.runtime === 'native' ? 'native' : 'claude',
      ...(f.model && f.runtime === 'claude-code' ? { lastUsedModel: { modelId: f.model, providerType: 'claude-code', providerLabel: 'Claude Code' } } : {}),
      mesh: { ...f, transcriptHere: false },
    });
  }
  return out;
}
