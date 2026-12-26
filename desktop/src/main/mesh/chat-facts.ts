// What the Resume list needs to know about each chat in the Mesh (owner decks "Chats", rounds one to three): which device it runs on, whether that device is
// on, and whether its contents can be read on THIS device. PURE: it reads the engine's chat rows (chat-read.ts) and the set of devices that are on, and answers
// plain facts (MeshChatFact). The list owns every word; nothing here decides anything about the chat.
//
// THE THREE STATES OF "CONTENTS" (see MeshChatFact):
//   here      the chat can be read on this device (all of it, or most of it with the rest not on its way);
//   arriving  it is being copied here from a device that is on (chats-3 D-1: the bar with real numbers);
//   away      not here and no device that has it is on (chats-3 D-2: "turn it on to open it"; awaiting the owner's confirmation).
// A chat this device runs itself is always `here`.
import { restComing, type ChatRow } from './chat-read';
import type { MeshChatFact } from '../../shared/mesh-devices-types';

export interface ChatFactsInput {
  /** This device (hex). */
  self: string;
  /** Devices (hex) that are on right now. */
  online: ReadonlySet<string>;
  /** Device names by id (active devices only). */
  names: ReadonlyMap<string, string>;
}

/** "Another device" stands in only for a host the roster no longer lists (a removed device): never a raw id on screen. */
const UNKNOWN_NAME = 'Another device';

// A copy a few lines behind in one of these states is being kept up as the chat is written: the lines are on their way, and no
// bar flickers. Any other state is one that asked for lines and waits (a first copy, a catch-up) or one that stopped.
const RECEIVING = new Set(['in-sync', 'comparing', 'serving']);

export function chatFacts(rows: readonly ChatRow[], d: ChatFactsInput): MeshChatFact[] {
  const out: MeshChatFact[] = [];
  for (const r of rows) {
    // WHY deleted chats are left out: they live in "Recently deleted", not in the list a person resumes from.
    if (r.deleted) continue;
    const sep = r.chatId.indexOf(':');
    if (sep < 1) continue;
    // A new chat with no message yet: no device is named for it and no copy exists (only a setting of it has travelled). Its own device does not list it either; listed here it read "Another device (offline)".
    if (!r.hostDevice && r.versions.length === 0 && r.state === 'ok') continue;
    // WHY the copy of the device the chat runs on, when it has one (review of live run 12): the row opens THAT copy, so its size and state must describe it, not the longest copy a device happens to hold. Every device picks the same version (the host's), so every device shows the same figures.
    const main = r.versions.find((v) => v.version === r.mainVersion) ?? r.versions.find((v) => v.writer === r.hostDevice) ?? r.versions[0];
    const isThis = r.hostDevice === d.self;
    const hostOn = isThis || d.online.has(r.hostDevice);
    const holdersOn = (!isThis && d.online.has(r.hostDevice)) || (main?.heldBy ?? []).some((h) => d.online.has(h));
    // WHY "readable" is about line bodies on THIS disk: a chat can be listed (its title and host are known) while none of it has been copied here.
    const readable = !!main && main.state !== 'not-copied-yet';
    let contents: MeshChatFact['contents'];
    if (isThis) contents = 'here';
    else if (!readable) contents = holdersOn ? 'arriving' : 'away';
    else contents = restComing(main, d.online) && !(main.lines > 0 && RECEIVING.has(main.state)) ? 'arriving' : 'here';   // (when nothing more can come, what is here is what there is)
    const bytesHere = main?.bytes ?? 0;
    // WHY an estimate: other devices say how many LINES they hold, never how many bytes. Held bytes scaled by the lines still to come is the closest honest number; null until some lines are here to scale from.
    const bytesTotal = main && main.lines > 0 ? Math.round(bytesHere * (main.lines + main.behindBy) / main.lines) : null;
    const holderName = (main?.heldBy ?? []).map((h) => d.names.get(h)).find((n): n is string => !!n) ?? null;
    out.push({
      chatId: r.chatId,
      sessionId: r.chatId.slice(sep + 1),
      title: r.title, ...(r.titleIsRename ? { titleIsRename: true as const } : {}), cwd: r.project, ...(r.note ? { note: r.note } : {}), lastUsedMs: r.lastUsedMs, ...(r.lastMessageMs != null ? { lastMessageMs: r.lastMessageMs } : {}), model: r.model, runtime: r.runtime,
      device: r.hostDevice, deviceName: isThis ? (d.names.get(d.self) ?? UNKNOWN_NAME) : (r.hostDeviceName ?? d.names.get(r.hostDevice) ?? UNKNOWN_NAME),
      isThisDevice: isThis, deviceOnline: hostOn, ...(r.needsContinue ? { needsContinue: r.needsContinue } : {}), ...(r.updateNeeded ? { updateNeeded: true as const } : {}), ...(r.syncStopped ? { syncStopped: true as const } : {}),
      contents, bytesHere, bytesTotal,
      ...(Object.keys(r.flags ?? {}).length > 0 ? { flags: r.flags } : {}),
      ...(r.empty ? { empty: true as const, ...(r.over ? { over: true as const } : {}) } : {}),
      // WHY the main version's flag: it is the version the chat runs as (talk-only is per version, decide.ts)
      ...(r.logicalVersions?.some((v) => v.main && v.talkOnly) ? { talkOnly: true as const } : {}),
      heldOn: contents === 'away' ? (holderName ?? r.hostDeviceName ?? UNKNOWN_NAME) : null,
    });
  }
  return out;
}
