// One list of past chats for every screen that shows them: this device's own, plus (with the Mesh on) the other devices' chats, merged the same way.
import path from 'path';
import { NO_FOLDER_DIR_NAME } from '../shared/no-folder';
import { listPastSessions } from './session-browser';
import { activeMeshUi } from './mesh/active';
import { meshKindOf, providerOfKind } from '../shared/mesh-chat-kind';
import { reportFailure } from './report-failure';
import type { PastSession } from '../shared/types';
import type { MeshChatFact } from '../shared/mesh-devices-types';
import type { MainChannelCtx } from './ipc/channel-def';
import type { MeshDevicesUi } from './mesh/devices-ui';

/** A phone or browser looking at this computer through Remote access. Not the Android app's own page on its phone (it holds the window's services), not a paired device. */
export const isVisit = (ctx: Pick<MainChannelCtx, 'door' | 'desktop' | 'peer'>): boolean => ctx.door === 'remote' && !ctx.desktop && ctx.peer !== true;

/** Would a plain Resume, which is all a visit has, start this chat here? The start gate's own questions (ipc-handlers.ts). */
async function startsForVisit(ui: MeshDevicesUi, row: PastSession, f: MeshChatFact): Promise<boolean> {
  if (f.needsContinue || f.updateNeeded) return false;
  const kind = meshKindOf(row.provider);
  if (!f.isThisDevice && (!f.transcriptHere || (await ui.chatElsewhere(kind, row.sessionId)) !== null)) return false;
  if (!row.missingProject) return true;
  const plan = await ui.startPlanFor(kind, row.sessionId, false);
  return !plan || (!('refuse' in plan) && !(plan.talkOnly && kind === 'antigravity'));
}

/**
 * A visit cannot watch a chat or "Continue here", so it gets only the rows it can resume, as ordinary rows. WHY decided here: phones on any version
 * then agree. (The full list from anywhere comes after the first release, deck mesh-sync.remote Q-1.)
 */
async function forVisit(ui: MeshDevicesUi, rows: PastSession[]): Promise<PastSession[]> {
  const kept = await Promise.all(rows.map(async (row) => {
    if (!row.mesh) return row;
    if (!(await startsForVisit(ui, row, row.mesh))) return null;
    const { mesh: _mesh, ...plain } = row;
    return plain as PastSession;
  }));
  return kept.filter((r): r is PastSession => r !== null);
}

/**
 * The Resume list with the chats of every paired device in it (Mesh, owner decks "Chats"). WHY it returns the very same promise when the Mesh is off: with the switch off the list
 * is byte for byte today's and nothing of the Mesh is loaded. With it on, the merge module is loaded on first use; a failure there is reported and the plain list still shows
 * (a person never loses their own chats because another device's could not be read).
 */
export function withMeshChats(rows: Promise<PastSession[]>, openIds?: ReadonlySet<string>, visit = false): Promise<PastSession[]> {
  const ui = activeMeshUi();
  if (!ui) return rows;
  return rows.then(async (list) => {
    try {
      const facts = await ui.chatFacts();
      if (!facts) return list;
      const merged = (await import('./mesh/browse-rows')).mergeMeshRows(await keepTypedNames(list, facts), facts, openIds);
      // WHY No folder is listed by this device's own path: by each writer's path the list would show a "No folder" group per device
      const here = await Promise.all(merged.map(async (r) => {
        const own = r.mesh && r.projectPath ? await ui.localFolder(r.projectPath) : null;
        return own && own !== r.projectPath && path.basename(own) === NO_FOLDER_DIR_NAME ? { ...r, projectPath: own } : r;
      }));
      // WHY here, async and cached (owner deck mesh-sync-talk-only-offer): the rows carry whether their project is on this device, so no screen ever asks per row
      const all = await (await import('./mesh/project-here')).markMissingProjects(here, Date.now, (d) => ui.localFolder(d));
      return visit ? await forVisit(ui, all) : all;
    } catch (cause) {
      reportFailure({ what: 'add the chats of the other devices to the Resume list (it shows this device\'s own)', cause, where: 'mesh.resume-list' });
      return list;
    }
  });
}

/**
 * A name a person typed is never a placeholder for the shared name to replace. WHY asked here and not by the list itself: only a row the shared name would change needs its
 * naming record read, and with the Mesh off nothing does.
 */
async function keepTypedNames(rows: PastSession[], facts: MeshChatFact[]): Promise<PastSession[]> {
  const shared = new Map(facts.flatMap((f) => [[f.sessionId, f], ...(f.placedAs ? [[f.placedAs, f] as const] : [])] as const));
  const { getNamingRecord } = await import('./conversations/service');
  return Promise.all(rows.map(async (row) => {
    const title = shared.get(row.sessionId)?.title;
    if (!row.nameIsFallback || !title || title === row.name || !(await getNamingRecord(providerOfKind(meshKindOf(row.provider)), row.sessionId))?.manual) return row;
    const { nameIsFallback: _placeholder, ...typed } = row;
    return typed;
  }));
}

/**
 * Every past chat for the project screens, each with the store folder name it counts under ON THIS DEVICE. A chat only another device has names that
 * device's folder; it counts under the folder of the copy here.
 */
export async function pastChatsByProject(visit = false): Promise<Array<{ slug: string; row: PastSession }>> {
  const rows = await withMeshChats(listPastSessions(), undefined, visit);
  const ui = activeMeshUi();
  if (!ui || !rows.some((r) => r.mesh)) return rows.map((row) => ({ slug: row.projectSlug, row }));
  const { defaultProjectFolder } = await import('./mesh/transcript-place');
  const here = new Map<string, Promise<string>>();
  const local = (d: string): Promise<string> => here.get(d) ?? here.set(d, ui.localFolder(d).catch(() => d /* benign: counted under the recorded folder */)).get(d)!;
  const placed = await Promise.all(rows.map(async (row) => {
    if (!row.mesh || !row.projectPath) return { slug: row.projectSlug, row };
    const at = await local(row.projectPath);
    // WHY a chat stored here is placed by its file, except when its project now lives at another folder ("Locate folder"): it stays with the project
    if (row.mesh.transcriptHere && at === row.projectPath) return { slug: row.projectSlug, row };
    return { slug: defaultProjectFolder(row.mesh.runtime, at) ?? row.projectSlug, row };
  }));
  return placed.sort((a, b) => b.row.lastModified - a.row.lastModified);
}
