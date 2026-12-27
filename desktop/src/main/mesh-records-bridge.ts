// mesh-records-bridge.ts — keeps the app's own tag, project and note files in step with the Mesh's copy of them.
//
// THE SHAPE: the files stay the read cache (Personal/Tags, Personal/ProjectSync, a chat record's note), so every screen and reader works as before. The Mesh holds the
// truth between devices as `setting` entries (mesh/control/settings.ts). Two directions, and neither can start the other:
//   * a LOCAL edit (a tag renamed, a project stopped, a note saved) announces itself (conversations/record-changes.ts, or mirrorToControlLog for a note) and goes into the Mesh;
//   * what ARRIVES in the Mesh is written into the files by the apply functions, which never announce. So nothing echoes back.
// On top of that every write into the Mesh first asks "does the Mesh already say this?" (MeshService.setSetting), so even a repeated or crossed message writes nothing.
//
// The personal Pages folder rides along (syncPersonalPages): it is carried as a shared folder, not as records.
//
// WHY here and not in mesh/: the Mesh code never reads the app's folders (home-guard); this file is the one place that knows both sides.
import os from 'node:os';
import path from 'node:path';
import { reportFailure } from './report-failure';
import { onLocalRecordChange, type RecordChange } from './conversations/record-changes';
import { applyRemoteTag, readTagsForImport } from './conversations/tag-registry';
import { applyRemoteProject, readProjectsForImport } from './sync-spaces/project-registry';
import { repoNameForSpace } from './sync-spaces/space-manager';
import { clampAt } from './mesh/control/clock';
import { STOP_BY_ID, cleanedSetting, projectKey, recordIdOf, scopeOfKey, tagKey, type SettingValue } from './mesh/control/settings';
import { PAGES_DIR } from './pages/pages-store';
import { startPrefsSync } from './synced-prefs/engine';
import { applyChatModes, chatModesOf, EFFORT_VALUES, type ChatModes } from './chat-modes';
import type { ConversationStore } from './conversations/conversation-store';
import type { NamingStore } from './conversations/naming-store';
import type { NamingRecord } from './conversations/naming-core';
import { hasRealTitle } from '../shared/session-title';
import { meshKindOf, providerOfKind, isMeshChatKind, type MeshChatKind } from '../shared/mesh-chat-kind';

/** The part of the running Mesh this file uses (MeshDevicesUi satisfies it; a test passes a double). */
export interface RecordsMesh {
  settingsOf(key: string): Promise<Record<string, SettingValue>>;
  setSetting(key: string, field: string, value: SettingValue, at?: number, keepAt?: boolean): Promise<boolean>;
  settingTimesOf(key: string): Promise<Record<string, number>>;
  recordSettings(): Promise<Array<{ key: string; settings: Record<string, SettingValue> }>>;
  chatSettings(): Promise<Array<{ key: string; settings: Record<string, SettingValue> }>>;
  onRecordChange(cb: (key: string) => void): () => void;
  /** Told when the logs start anew (MeshService.onLogStart). Absent in a test double. */
  onLogStart?(cb: () => void): () => void;
  knowsChat(chatId: string): Promise<boolean>;
  /** The chat's one name (MeshService.nameOfChat) and the way to change it. Absent in a test double. */
  nameOfChat?(chat: string): Promise<{ title: string; renamed: boolean; at: number } | null>;
  /** `at`: when the person typed it, for a name typed before the other devices could be told. */
  renameChat?(chat: string, title: string, at?: number): Promise<void>;
  /** The app's own automatic name for a chat; taken only from the device that runs it (MeshService.titleGenerated). */
  titleGenerated?(chat: string, title: string): Promise<void>;
  /** The chat a conversation id of this device belongs to (MeshService.chatKeyFor): a moved chat runs under an id that is not its own. */
  chatKeyFor?(kind: MeshChatKind, conversationId: string): string;
  /** The flags the log holds for a chat (`tag:<id>` among them). */
  flagsOf(chat: string): Promise<Record<string, boolean>>;
  flagChat(chatId: string, name: string, on: boolean, at?: number): Promise<void>;
  /** When each of those was set (MeshService.flagTimesOf). Absent in a test double: the Mesh's value then wins. */
  flagTimesOf?(chat: string): Promise<Record<string, number>>;
  /** The session id of the file this device placed the chat in under a fresh name (MeshService.placedSessionOf), or null. */
  placedSessionOf?(chat: string): string | null;
  /** Is a transcript file of this chat known to be on this device (MeshService.holdsChatFile)? Never guesses yes. */
  holdsChatFile?(chat: string): boolean;
  /** Carry the personal Pages folder between devices (MeshService.syncPersonalPages). Absent in a test double that has no files. */
  syncPersonalPages?(folder: string): Promise<boolean>;
  /** Carry the person's own files in Personal (MeshService.syncPersonalFiles). */
  syncPersonalFiles?(folder: string): Promise<boolean>;
  /** Carry the person's own specialists (MeshService.syncSpecialists). */
  syncSpecialists?(folder: string): Promise<boolean>;
  /** Carry installed themes while "sync theme across devices" is on (MeshService.syncThemes). */
  syncThemes?(folder: string, on: boolean): Promise<boolean>;
  /** MeshService.isFirstDeviceOfSet: whose values win when two devices meet with settings of their own. */
  isFirstDeviceOfSet?(): boolean;
}
export interface RecordsBridgeDeps {
  /** Where the everyday settings' sync keeps what it last agreed on (the Mesh folder). Absent = they are not synced (a test without them). */
  prefsDir?: string;
  /** Told which synced settings were just written from another device (the screens re-read them). */
  settingsArrived?(rows: string[]): void;
  personalRoot(): string | null;
  store(): ConversationStore | null;
  now?: () => number;
  /** Where local edits are announced from (default: the registries' own bus). A test runs two devices in one process and routes each one's edits to its own bridge. */
  localChanges?: (fn: (c: RecordChange) => void) => () => void;
  /** Where a chat's own effort / Fast mode are kept on this device (default: chat-modes.ts). A test runs two devices in one process, so each gets its own. */
  chatModes?: { of(id: string): Promise<ChatModes>; apply(id: string, patch: ChatModes): Promise<boolean> };
  /** Told after a file changed because of another device, so the screens that show it ask again. */
  refreshed?: (what: 'tags' | 'projects' | 'notes' | 'flags' | 'names', detail?: { sessionId: string; note?: string; flag?: string; value?: boolean; title?: string }) => void;
  /** Where this device keeps the names a person gave chats. Absent = names are left as they are. */
  naming?: Pick<NamingStore, 'get'> & { mutate(provider: string, id: string, fn: (cur: NamingRecord) => NamingRecord): Promise<unknown> };
  /** The chat has this name: open tabs of it show it. `renamed`: a person typed it; `adopted`: a record here that had no name just took it. */
  shown?: (chat: string, title: string, how: { renamed: boolean; adopted: boolean }) => void;
}

const RECORD_PROVIDERS = ['claude', 'native', 'antigravity'] as const;
const chatParts = (chat: string): { provider: (typeof RECORD_PROVIDERS)[number]; id: string } | null => {
  const i = chat.indexOf(':'); if (i < 1) return null;
  const rt = chat.slice(0, i); const id = chat.slice(i + 1);
  return id && isMeshChatKind(rt) ? { provider: providerOfKind(rt), id } : null;
};
const asBool = (v: SettingValue | undefined): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const asText = (v: SettingValue | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

export function startRecordsBridge(mesh: RecordsMesh, d: RecordsBridgeDeps): { stop(): void; ready: Promise<void> } {
  const now = d.now ?? Date.now;
  let stopped = false;
  /** chat -> the typed name the screens were last told. */
  const toldName = new Map<string, string>();
  const chatKey = (kind: MeshChatKind, id: string): string => mesh.chatKeyFor?.(kind, id) ?? `${kind}:${id}`;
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
      // a stop by shared id has no project file: device sync reads it from the log at its next look
      if (name.startsWith(STOP_BY_ID)) { d.refreshed?.('projects'); return; }
      const s = await mesh.settingsOf(key);
      if (await applyRemoteProject(root, name, repoNameForSpace({ id: `project:${name}`, kind: 'project', root: '' }), { displayName: asText(s.displayName), description: asText(s.description), stops: asText(s.stops), onAgain: asText(s.onAgain), stopped: asBool(s.stopped), removed: asBool(s.removed) }, now())) d.refreshed?.('projects');
    } else if (scope === 'chat') { await applyChat(key); }
  }
  // A time from a file can be anything (a wrong clock, a hand-made value): held to what the log accepts; one that is not a date counts as no time.
  const timeOf = (iso: string | undefined): number => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? clampAt(t, Date.now()) : 0; };
  // Pin, complete and tags, kept the same in this device's record and in the Mesh, BOTH ways, per flag: the newer one wins. WHY not simply "the Mesh's value": a value set here while the Mesh was off, or
  // when "the other devices were not told", is newer than what the Mesh holds. A value written into the record keeps the Mesh's time, or it would pass for newer than a later change made elsewhere.
  // A chat with no record gets one only when its file is on this device (a chat just taken over may not have one yet); otherwise it would be a blank "phantom" (see applyNote).
  const ourFlag = (name: string): boolean => name === 'priority' || name === 'complete' || name.startsWith('tag:');
  async function syncFlags(chat: string): Promise<void> {
    const p = chatParts(chat); const store = d.store(); if (!p || !store) return;
    const here = (await recordsOf(chat)).map((r) => ({ id: r.id, flags: r.rec?.flags ?? {} }));
    const log = await mesh.flagsOf(chat); const times = await mesh.flagTimesOf?.(chat) ?? {};
    const known = await mesh.knowsChat(chat);
    const names = new Set([...Object.keys(log), ...here.flatMap((h) => Object.keys(h.flags))].filter(ourFlag));
    for (const name of names) {
      const mine = here.map((h) => h.flags[name]).filter(Boolean).sort((x, y) => timeOf(y.updatedAt) - timeOf(x.updatedAt))[0];
      let value = log[name]; let at = times[name] ?? 0;
      // WHY a flag that is off here and unknown to the Mesh writes nothing: absent already reads as off
      if (known && mine && (value === undefined ? mine.value : mine.value !== value && timeOf(mine.updatedAt) > at && times[name] !== undefined)) {
        value = mine.value; at = timeOf(mine.updatedAt);
        await mesh.flagChat(chat, name, value, at);
      }
      if (value === undefined) continue;
      for (const h of here) {
        if ((h.flags[name]?.value ?? false) === value) continue;
        await store.setFlag(p.provider, h.id, name, value, at ? new Date(at).toISOString() : undefined);
        d.refreshed?.('flags', { sessionId: h.id, flag: name, value });
      }
    }
  }
  // A chat's own effort level and Fast mode (chat-modes.ts). Written into this device's copy only; the device that RUNS the chat types them into Claude Code when it starts (ipc-handlers.ts), so nothing here touches a live session.
  // A Claude Code chat only (an assistant chat has neither setting). A value that is not a known level is ignored (the Mesh reader already refuses it; this is the second lock).
  async function applyChatModesOf(chat: string): Promise<void> {
    const p = chatParts(chat); if (!p || p.provider !== 'claude') return;
    const s = await mesh.settingsOf(chat);
    const effort = typeof s.effort === 'string' && EFFORT_VALUES.includes(s.effort) ? s.effort : undefined;
    await (d.chatModes?.apply ?? applyChatModes)(p.id, { effort, fast: asBool(s.fast) });
    await shareChatModes(chat, p.id);
  }
  // The values this device holds for a chat the Mesh knows but has no value for: they go in, so the other devices show them. Never over a value the Mesh already has.
  // WHY on every change of a chat and not only at start: values chosen in a new chat's first seconds are saved before the Mesh knows the chat, and nothing announced them again.
  async function shareChatModes(chat: string, id: string): Promise<void> {
    const own = await (d.chatModes?.of ?? chatModesOf)(id); if (own.effort === undefined && own.fast === undefined) return;
    if (!(await mesh.knowsChat(chat))) return;
    const have = await mesh.settingsOf(chat);
    if (own.effort !== undefined && have.effort === undefined) await mesh.setSetting(chat, 'effort', own.effort);
    if (own.fast !== undefined && have.fast === undefined) await mesh.setSetting(chat, 'fast', own.fast);
  }
  // EVERY record this device keeps for one chat. A move can run the chat under a new conversation id here (a file placed beside an older one), so it has a record under its own id and one under the id it runs as;
  // name, note, pin and tags are the chat's, so each is written to both. A record that does not exist is made only where the chat's file is, or it would be a blank "phantom" (conversations/service.ts C1).
  async function recordsOf(chat: string): Promise<Array<{ id: string; rec: Awaited<ReturnType<ConversationStore['get']>> | null }>> {
    const p = chatParts(chat); const store = d.store(); if (!p || !store) return [];
    const placed = mesh.placedSessionOf?.(chat) ?? null;
    const fileHere = mesh.holdsChatFile?.(chat) ?? false;
    const out: Array<{ id: string; rec: Awaited<ReturnType<ConversationStore['get']>> | null }> = [];
    for (const id of new Set([p.id, ...(placed ? [placed] : [])])) {
      const rec = await store.get(p.provider, id);
      if (rec || (fileHere && id === (placed ?? p.id))) out.push({ id, rec: rec ?? null });
    }
    return out;
  }
  async function applyNote(chat: string): Promise<void> {
    const p = chatParts(chat); const store = d.store(); if (!p || !store) return;
    const here = await recordsOf(chat); if (here.length === 0) return;
    let note = (await mesh.settingsOf(chat)).note; let at = (await mesh.settingTimesOf(chat)).note ?? 0;
    // WHY also the cleaned form (2026-12-19): the Mesh may hold the person's note in its stored form (line breaks normalised); that is the same note, so the file is left alone
    const same = (mine: string | undefined): boolean => mine === note || (note !== undefined && mine !== undefined && cleanedSetting('note', mine) === note);
    // WHY newest wins here too (see syncFlags). An empty note here never wins: a record that never had one looks the same as one that was cleared.
    const mine = here.map((h) => h.rec).filter((r) => !!r?.note).sort((x, y) => timeOf(y!.noteUpdatedAt) - timeOf(x!.noteUpdatedAt))[0];
    if (mine && !same(mine.note) && (typeof note !== 'string' || timeOf(mine.noteUpdatedAt) > at)) {
      if (!(await mesh.knowsChat(chat))) return;
      note = mine.note; at = timeOf(mine.noteUpdatedAt);
      await mesh.setSetting(chat, 'note', mine.note, at, true);
    }
    if (typeof note !== 'string') return;
    for (const h of here) {
      if (same(h.rec?.note) || (!h.rec && !note)) continue;
      await store.setNote(p.provider, h.id, note, at ? new Date(at).toISOString() : undefined);
      // WHY the chat and its new note ride along: the screens that already show this chat (the Resume list and its details box) update that one row from the event, and only a plain "something changed" told nothing to them (a note that arrived from another device stayed unseen for minutes)
      d.refreshed?.('notes', { sessionId: h.id, note });
    }
  }
  // The name. A person's rename is written over every record's name (newest wins, as above). A generated name only fills a record that has none: without it, a chat moved here was named after the first words typed
  // AFTER the move, and that name then replaced the chat's name on every device.
  async function applyName(chat: string): Promise<void> {
    const p = chatParts(chat); const store = d.store(); const naming = d.naming; if (!p) return;
    let name = await mesh.nameOfChat?.(chat) ?? null;
    const here = store && naming ? await recordsOf(chat) : [];
    const owned = await Promise.all(here.map(async (h) => ({ ...h, own: await naming!.get(p.provider, h.id) })));
    const newest = owned.map((h) => h.own).filter((o) => !!o?.manual).sort((x, y) => timeOf(y!.manualAt) - timeOf(x!.manualAt))[0];
    // A name typed here that the other devices never heard of (typed with sync off, or before they knew the chat) goes to them, dated when it was typed: of two typed names the later one wins, whichever device pairs first.
    if (newest?.manual && mesh.renameChat && newest.manual !== name?.title && (!name?.renamed || timeOf(newest.manualAt) > name.at) && await mesh.knowsChat(chat)) {
      await mesh.renameChat(chat, newest.manual, timeOf(newest.manualAt) || undefined); name = { title: newest.manual, renamed: true, at: timeOf(newest.manualAt) };
    }
    if (!name) return;
    const { title, renamed, at } = name;
    // The running computer's own automatic name is the chat's: it names a chat at the first message, before the Mesh has claimed it, so that name is offered again here (refused unless the chat runs here).
    const ran = owned.find((h) => h.id === (mesh.placedSessionOf?.(chat) ?? p.id));
    if (!renamed && ran?.own?.auto && !ran.own.manual && ran.own.auto !== title) await mesh.titleGenerated?.(chat, ran.own.auto);
    let adopted = false;
    for (const h of owned) {
      if (renamed) {
        if (h.own?.manual === title) continue;
        const stamp = new Date(at || now()).toISOString();
        await naming!.mutate(p.provider, h.id, (cur) => ({ ...cur, manual: title, manualAt: stamp }));
      } else {
        if (h.own?.manual || hasRealTitle(h.rec?.title, undefined)) continue;
        await naming!.mutate(p.provider, h.id, (cur) => ({ ...cur, auto: title, autoAt: new Date(now()).toISOString() }));
        adopted = true;
      }
      await store!.setTitle(p.provider, h.id, title);
    }
    // WHY for the chat's ids and not only for records written: an open chat list also has rows for chats this device keeps no record of. Once per new name, so ordinary news of a chat refreshes nothing.
    if (renamed && toldName.get(chat) !== title) {
      toldName.set(chat, title);
      const placed = mesh.placedSessionOf?.(chat);
      for (const id of new Set([p.id, ...(placed ? [placed] : [])])) d.refreshed?.('names', { sessionId: id, title });
    }
    d.shown?.(chat, title, { renamed, adopted });
  }
  async function applyChat(chat: string): Promise<void> { await applyName(chat); await applyNote(chat); await applyChatModesOf(chat); await syncFlags(chat); }

  // ---- files -> Mesh: a local edit ----
  const toMesh = (c: RecordChange): Promise<void> => enqueue('tell the other devices about a tag or project change (it stays on this one)', async () => {
    const key = c.kind === 'tag' ? tagKey(c.id) : c.kind === 'chat' ? c.chat : projectKey(c.name);
    for (const [field, value] of Object.entries(c.fields)) if (value !== undefined) await mesh.setSetting(key, field, value as SettingValue);
  });

  // ---- files -> Mesh: the import (safe to run again, and on two devices at once) ----
  // THE RULE, per field: the newer of "what this device holds" and "what the Mesh holds" wins, judged by the time each was really set.
  //   * the Mesh has no value: the local one goes in;
  //   * the local value is NEWER than the Mesh's: it goes in with its own original time, so it wins on every device (a tag renamed here after the other device had already switched must not be lost);
  //   * the local value is older (or the same): it gives way, and the apply pass below then writes the Mesh's value into the file.
  // WHY the original time is kept exactly (keepAt): the usual "at least 1 after everything seen" lift would stamp an old value as if it were new. A stopped / removed project (sticky) has no time to compare: it goes in whenever the Mesh does not already say true.
  // WHY this is safe to repeat and for two devices at once: once a value is in, the next pass finds the same value (nothing written); two devices importing the same record write the same time and value.
  async function putField(key: string, have: Record<string, SettingValue>, times: Record<string, number>, f0: { field: string; value: SettingValue; at: number }, sticky: boolean): Promise<void> {
    // WHY clamped (the control log's clock rule, control/clock.ts): `at` here comes from a FILE's date, which can be anything (a restored backup, a wrong clock, a hand-made value in the far future). Kept exactly it would be
    // written as the entry's time and lift every later time past what the log's wire format can hold. clampAt holds it to a day past this device's clock; a time that is not a number counts as no time.
    const f = { ...f0, at: Number.isFinite(f0.at) ? clampAt(f0.at, Date.now()) : 0 };
    // token sets only ever grow: the setting keeps what is new
    if (f.field === 'stops' || f.field === 'onAgain' || !(f.field in have)) { await mesh.setSetting(key, f.field, f.value, f.at, true); return; }
    if (have[f.field] === f.value) return;
    if (sticky ? have[f.field] !== true && f.value === true : f.at > (times[f.field] ?? 0)) await mesh.setSetting(key, f.field, f.value, f.at, true);
  }
  const STICKY = new Set(['removed', 'deleted']);
  async function importLocal(): Promise<void> {
    const root = tagsRoot();
    if (root) for (const t of await readTagsForImport(root)) {
      const key = tagKey(t.id); const have = await mesh.settingsOf(key); const times = await mesh.settingTimesOf(key);
      for (const f of t.fields) await putField(key, have, times, f, STICKY.has(f.field));
    }
    const personal = d.personalRoot();
    if (personal) for (const p of await readProjectsForImport(personal)) {
      const key = projectKey(p.name); const have = await mesh.settingsOf(key); const times = await mesh.settingTimesOf(key);
      for (const f of p.fields) await putField(key, have, times, f, STICKY.has(f.field));
    }
    // notes: only for a chat the Mesh already knows (a note must never be what makes the Mesh list a chat)
    const store = d.store();
    if (store) for (const provider of RECORD_PROVIDERS) for (const rec of await store.list(provider)) {
      if (!rec.note) continue;
      const key = chatKey(meshKindOf(provider), rec.id);
      if (!(await mesh.knowsChat(key))) continue;
      const at = Date.parse(rec.noteUpdatedAt);
      await putField(key, await mesh.settingsOf(key), await mesh.settingTimesOf(key), { field: 'note', value: rec.note, at: Number.isNaN(at) ? 0 : at }, false);
    }
  }
  // Chats the Mesh knows whose record here carries a flag it has never heard of (set before this device had the Mesh): the same rule, at start.
  async function importChatFlags(): Promise<void> {
    const store = d.store(); if (!store) return;
    for (const provider of RECORD_PROVIDERS) for (const rec of await store.list(provider)) {
      if (Object.keys(rec.flags ?? {}).some(ourFlag)) await syncFlags(chatKey(meshKindOf(provider), rec.id));
    }
  }
  // Names, the same way. WHY every record and not only chats with settings: a chat that was only renamed (or titled) has none, and nothing else would look at it until it changed again.
  async function importNames(): Promise<void> {
    const store = d.store(); if (!store) return;
    for (const provider of RECORD_PROVIDERS) for (const rec of await store.list(provider)) {
      const key = chatKey(meshKindOf(provider), rec.id);
      if (await mesh.knowsChat(key)) await applyName(key);
    }
  }
  async function importChatModes(): Promise<void> {
    const store = d.store(); if (!store) return;
    for (const rec of await store.list('claude')) await shareChatModes(chatKey('claude-code', rec.id), rec.id);
  }
  async function applyAll(): Promise<void> {
    for (const r of await mesh.recordSettings()) await applyKey(r.key);
    for (const c of await mesh.chatSettings()) await applyChat(c.key);
  }

  const offLocal = (d.localChanges ?? onLocalRecordChange)((c) => { void toMesh(c); });
  const offMesh = mesh.onRecordChange((key) => { void enqueue('apply a tag, project or note change from another device (it applies at the next change)', () => applyKey(key)); });
  const copyRecords = (): Promise<void> => enqueue('copy tags, projects and notes between this device and the Mesh (it runs again at the next start)', async () => { await importLocal(); await importNames(); await importChatModes(); await importChatFlags(); await applyAll(); });
  // WHY here too: the personal Pages folder is the same kind of thing (the person's own, kept in step across devices) and starts at the same moment. Its own step, so a failure of one never stops the other.
  const sharePages = (): Promise<void> => enqueue('carry the personal Pages folder to the other devices (it stays on this one; the next start tries again)', async () => {
    const root = d.personalRoot(); if (root && mesh.syncPersonalPages) await mesh.syncPersonalPages(path.join(root, PAGES_DIR));
  });
  const shareFiles = (): Promise<void> => enqueue('carry your files in the Personal folder to the other devices (they stay on this one; the next start tries again)', async () => {
    const root = d.personalRoot(); if (root && mesh.syncPersonalFiles) await mesh.syncPersonalFiles(root);
  });
  // Only in the app (prefsDir): a test's two devices share one home folder.
  const shareSpecialists = (): Promise<void> => enqueue('carry your specialists to the other devices (they stay on this one; the next start tries again)', async () => {
    if (d.prefsDir) await mesh.syncSpecialists?.(path.join(os.homedir(), '.youcoded', 'specialists'));
  });
  const all = (): Promise<unknown> => Promise.all([copyRecords(), sharePages(), shareFiles(), shareSpecialists()]);
  // WHY again when the logs start anew: a device pairing for the first time had no set (or its own) when the app started, and must not need a restart. Safe to repeat (see the rule above).
  const offStart = mesh.onLogStart?.(() => { void all(); });
  const prefs = d.prefsDir ? startPrefsSync(mesh, { stateFile: path.join(d.prefsDir, 'synced-prefs.json'), replacedFile: path.join(d.prefsDir, 'synced-prefs-replaced.json'),
    onArrived: (rows) => d.settingsArrived?.(rows),
    onThemeSwitch: async (on) => (mesh.syncThemes ? mesh.syncThemes(path.join(os.homedir(), '.claude', 'wecoded-themes'), on) : false) }) : null;
  return { stop: () => { stopped = true; offLocal(); offMesh(); offStart?.(); prefs?.stop(); }, ready: all().then(() => undefined) };
}
