// mesh-records-bridge.ts — keeps the app's own tag, project and note files in step with the Mesh's copy of them.
//
// THE SHAPE: the files stay the read cache (Personal/Tags, Personal/ProjectSync, a chat record's note), so every screen and reader works as before. The Mesh holds the
// truth between devices as `setting` entries (mesh/control/settings.ts). Two directions, and neither can start the other:
//   * a LOCAL edit (a tag renamed, a project stopped, a note saved) announces itself (conversations/record-changes.ts, or mirrorToControlLog for a note) and goes into the Mesh;
//   * what ARRIVES in the Mesh is written into the files by the apply functions, which never announce. So nothing echoes back.
// On top of that every write into the Mesh first asks "does the Mesh already say this?" (MeshService.setSetting), so even a repeated or crossed message writes nothing.
//
// WHY here and not in mesh/: the Mesh code never reads the app's folders (home-guard); this file is the one place that knows both sides.
import path from 'node:path';
import { reportFailure } from './report-failure';
import { onLocalRecordChange, type RecordChange } from './conversations/record-changes';
import { applyRemoteTag, readTagsForImport } from './conversations/tag-registry';
import { applyRemoteProject, readProjectsForImport } from './sync-spaces/project-registry';
import { repoNameForSpace } from './sync-spaces/space-manager';
import { projectKey, recordIdOf, scopeOfKey, tagKey, type SettingValue } from './mesh/control/settings';
import type { ConversationStore } from './conversations/conversation-store';

/** The part of the running Mesh this file uses (MeshDevicesUi satisfies it; a test passes a double). */
export interface RecordsMesh {
  settingsOf(key: string): Promise<Record<string, SettingValue>>;
  setSetting(key: string, field: string, value: SettingValue, at?: number): Promise<boolean>;
  recordSettings(): Promise<Array<{ key: string; settings: Record<string, SettingValue> }>>;
  chatSettings(): Promise<Array<{ key: string; settings: Record<string, SettingValue> }>>;
  onRecordChange(cb: (key: string) => void): () => void;
  knowsChat(chatId: string): Promise<boolean>;
}
export interface RecordsBridgeDeps {
  personalRoot(): string | null;
  store(): ConversationStore | null;
  now?: () => number;
  /** Where local edits are announced from (default: the registries' own bus). A test runs two devices in one process and routes each one's edits to its own bridge. */
  localChanges?: (fn: (c: RecordChange) => void) => () => void;
  /** Told after a file changed because of another device, so the screens that show it ask again. */
  refreshed?: (what: 'tags' | 'projects' | 'notes') => void;
}

const chatParts = (chat: string): { provider: 'claude' | 'native'; id: string } | null => {
  const i = chat.indexOf(':'); if (i < 1) return null;
  const rt = chat.slice(0, i); const id = chat.slice(i + 1);
  return id && (rt === 'claude-code' || rt === 'native') ? { provider: rt === 'native' ? 'native' : 'claude', id } : null;
};
const asBool = (v: SettingValue | undefined): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const asText = (v: SettingValue | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

export function startRecordsBridge(mesh: RecordsMesh, d: RecordsBridgeDeps): { stop(): void; ready: Promise<void> } {
  const now = d.now ?? Date.now;
  let stopped = false;
  // One thing at a time: an apply and a local write of the same record must not interleave.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (what: string, fn: () => Promise<void>): Promise<void> => {
    const run = queue.then(() => (stopped ? undefined : fn()));
    queue = run.catch((cause) => reportFailure({ what, cause, where: 'mesh.records-bridge' }));
    return run.then(() => undefined, () => undefined);
  };
  const tagsRoot = (): string | null => { const r = d.personalRoot(); return r ? path.join(r, 'Tags') : null; };

  // ---- Mesh -> files (never announces) ----
  async function applyKey(key: string): Promise<void> {
    const scope = scopeOfKey(key);
    if (scope === 'tag-def') {
      const root = tagsRoot(); const id = recordIdOf(key); if (!root || !id) return;
      const s = await mesh.settingsOf(key);
      if (await applyRemoteTag(root, id, { label: asText(s.label), color: asText(s.color), archived: asBool(s.archived), deleted: asBool(s.deleted) }, now())) d.refreshed?.('tags');
    } else if (scope === 'project') {
      const root = d.personalRoot(); const name = recordIdOf(key); if (!root || !name) return;
      const s = await mesh.settingsOf(key);
      if (await applyRemoteProject(root, name, repoNameForSpace({ id: `project:${name}`, kind: 'project', root: '' }), { displayName: asText(s.displayName), description: asText(s.description), stopped: asBool(s.stopped), removed: asBool(s.removed) }, now())) d.refreshed?.('projects');
    } else if (scope === 'chat') await applyNote(key);
  }
  // WHY only a chat this device already has a record for: setNote on an id with no record would make one (a blank "phantom" the app prunes and the other devices would see, conversations/service.ts C1). The note is applied the next time the chat changes
  // (its first claim, a reply), which is when its record appears.
  async function applyNote(chat: string): Promise<void> {
    const p = chatParts(chat); const store = d.store(); if (!p || !store) return;
    const note = (await mesh.settingsOf(chat)).note; if (typeof note !== 'string') return;
    const rec = await store.get(p.provider, p.id);
    if (!rec || rec.note === note) return;
    await store.setNote(p.provider, p.id, note);
    d.refreshed?.('notes');
  }

  // ---- files -> Mesh: a local edit ----
  const toMesh = (c: RecordChange): Promise<void> => enqueue('tell the other devices about a tag or project change (it stays on this one)', async () => {
    const key = c.kind === 'tag' ? tagKey(c.id) : projectKey(c.name);
    for (const [field, value] of Object.entries(c.fields)) if (value !== undefined) await mesh.setSetting(key, field, value as SettingValue);
  });

  // ---- files -> Mesh: the one-time import (safe to run again, and on two devices at once) ----
  // WHY only a field the Mesh does not have yet: the first device to switch must not drop what the old sync gathered from the others, but a device that switches later must not overwrite what the Mesh already settled.
  // WHY each value keeps the time it was really set: two devices that import the same record then write the same entry content (same time, same value), and if they differ the genuinely newer one wins, on both.
  async function importLocal(): Promise<void> {
    const root = tagsRoot();
    if (root) for (const t of readTagsForImport(root)) {
      const key = tagKey(t.id); const have = await mesh.settingsOf(key);
      for (const f of t.fields) if (!(f.field in have)) await mesh.setSetting(key, f.field, f.value, f.at);
    }
    const personal = d.personalRoot();
    if (personal) for (const p of await readProjectsForImport(personal)) {
      const key = projectKey(p.name); const have = await mesh.settingsOf(key);
      for (const f of p.fields) if (!(f.field in have)) await mesh.setSetting(key, f.field, f.value, f.at);
    }
    // notes: only for a chat the Mesh already knows (a note must never be what makes the Mesh list a chat)
    const store = d.store();
    if (store) for (const provider of ['claude', 'native'] as const) for (const rec of await store.list(provider)) {
      if (!rec.note) continue;
      const key = `${provider === 'native' ? 'native' : 'claude-code'}:${rec.id}`;
      if (!(await mesh.knowsChat(key)) || 'note' in (await mesh.settingsOf(key))) continue;
      const at = Date.parse(rec.noteUpdatedAt);
      await mesh.setSetting(key, 'note', rec.note, Number.isNaN(at) ? undefined : at);
    }
  }
  async function applyAll(): Promise<void> {
    for (const r of await mesh.recordSettings()) await applyKey(r.key);
    for (const c of await mesh.chatSettings()) await applyNote(c.key);
  }

  const offLocal = (d.localChanges ?? onLocalRecordChange)((c) => { void toMesh(c); });
  const offMesh = mesh.onRecordChange((key) => { void enqueue('apply a tag, project or note change from another device (it applies at the next change)', () => applyKey(key)); });
  const ready = enqueue('copy tags, projects and notes between this device and the Mesh (it runs again at the next start)', async () => { await importLocal(); await applyAll(); });
  return { stop: () => { stopped = true; offLocal(); offMesh(); }, ready };
}
