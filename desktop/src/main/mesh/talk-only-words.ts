// talk-only-words.ts — the ONLY sentences the "talk here, files stay there" engine ever puts in front of the ASSISTANT.
//
// *** NEEDS OWNER APPROVAL. *** None of these sentences has been approved by the owner yet. They are drafts. They are read by the assistant
// (added to its instructions when the chat starts; never written into the chat's own history, never shown to the person), but what the assistant
// then says to the person is shaped by them, so the owner decides the words. Change them HERE and nowhere else (a test pins that no other file
// carries them).
//
// WHY the notes ride the assistant's instructions and not a line in the chat: nothing already in the chat may be edited, and the chat file is
// shared and copied between devices; a line added there would have to be carried, ordered and de-duplicated by the sync. The instructions are
// rebuilt at every start, so the right note is simply the one for how this start is going.

/**
 * WHY (reviewer item 3): a device name is typed by the person and travels on Claude Code's command line (`--append-system-prompt <note>`). On Windows the
 * program can be an npm `.cmd` shim, which cmd.exe re-reads, and there `& | < > ^ % "` and line breaks are command syntax, not text. We cannot prove the
 * quoting layers safe for every name, so the name is cut down to letters, digits, spaces and `. _ -` (nothing cmd.exe or a shell treats specially), at most
 * 60 characters. A name that is empty afterwards is treated as unknown. The fixed sentences below use only letters, spaces and `, . ' ;` (a test pins it).
 */
export function safeDeviceName(device: string | null | undefined): string | null {
  if (!device) return null;
  const clean = device.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return clean || null;
}

/** Talk-only start: the project's files are on another device. `device` is that device's name, or null when it is not known. */
export function talkOnlyNote(rawDevice: string | null): string {
  const device = safeDeviceName(rawDevice);
  const where = device ? `on ${device}` : 'on another of the person\'s devices';
  return `This chat's project files are ${where}, not on this device. The folder this session is running in is an empty placeholder, not the project; never describe it as the project or as where the files are. `
    + 'You cannot read, search, create, change or run anything here. '
    + 'You still have the whole conversation, so you can answer, explain and plan. If the person asks about the files, say plainly that they are on the other device and that the work can continue there.';
}

/** The first start after talk-only ended: this device (or the one the chat moved back to) has the project again. */
export const FILES_BACK_NOTE = 'This chat is running on a device that has the project\'s files again. You can read, change and run things normally. '
  + 'Earlier in this conversation you may have said you could not reach the files; that was true then and is not true now.';
