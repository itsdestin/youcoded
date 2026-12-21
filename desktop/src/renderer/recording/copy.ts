// How a recording is told to the model and recognised in the chat (card 267 task 10, design §10). Pure.
//
// §10: "Audio-capable models get the WAV; others (Claude Code included) get the built-in speech-to-text's written copy; the recording stays in the message."

/** The files the recorder makes (main/media/recording-store.ts). WHY the name and the folder are both checked: a chat message can carry any path, and only a
 *  file the app itself named, in the folder the app keeps recordings in, is drawn as a sound. */
export function isRecordingPath(p: string): boolean {
  const parts = p.replace(/\\/g, '/').split('/');
  const name = parts[parts.length - 1] ?? '';
  const dir = parts[parts.length - 2] ?? '';
  const home = dir === 'YouCoded' && parts[parts.length - 3] === 'Music';
  // WHY: since 2026-12-19 a new recording is saved in the app's own per-chat folder (<home>/.youcoded/recordings/<chat>/); the project's Recordings folder and Music/YouCoded
  // are still recognised so recordings an earlier version saved there keep drawing as sounds.
  const own = parts[parts.length - 3] === 'recordings' && parts[parts.length - 4] === '.youcoded' && dir !== '';
  return /^Recording \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}( \(\d+\))?\.wav$/.test(name) && (dir === 'Recordings' || home || own);
}

export type RecordingDelivery = 'recording' | 'written-copy';
/** Which way a recording reaches the chat's model. `modelHearsSound` is undefined while nothing says the model takes sound (every chat today): that is the written copy. */
export function deliveryFor(a: { provider: 'native' | 'claude-code' | string; modelHearsSound: boolean | undefined }): RecordingDelivery {
  switch (a.provider) {
    case 'native': return a.modelHearsSound === true ? 'recording' : 'written-copy';
    // Claude Code and Antigravity: the app cannot hand their models a sound, so they always get the words.
    default: return 'written-copy';
  }
}

const OPEN = '[Written copy of the attached recording: ';
/** One line, brackets and line breaks of the words removed so the line can always be found and dropped again. */
export function writtenCopyBlock(words: string): string {
  return `${OPEN}${words.replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' ').trim()}]`;
}
/** The message as the person wrote it: the written copies the composer added for the model are not shown back in their own bubble. */
export function stripWrittenCopies(text: string): string {
  return text.replace(/(?:\n\n)?\[Written copy of the attached recording: [^\]]*\]/g, '').replace(/^\n+|\n+$/g, '');
}

const IN_WORDS = /(?<![^\s])(?:[A-Za-z]:[\\/]|\/)[^\n]*?[\\/](?:Recordings|Music[\\/]YouCoded|\.youcoded[\\/]recordings[\\/][^\\/\n]+)[\\/]Recording \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}(?: \(\d+\))?\.wav/g;
/** Splits a message into plain words and the recordings named in them. WHY: a chat read back from Claude Code's record has lost its attachment list, and the
 *  general path finder cannot tell where a path with spaces ends, so the recorder's own file names are found by their exact shape instead. */
export function splitRecordingRuns(text: string): Array<{ type: 'text'; value: string } | { type: 'recording'; path: string }> {
  const out: Array<{ type: 'text'; value: string } | { type: 'recording'; path: string }> = [];
  let at = 0;
  for (const m of text.matchAll(IN_WORDS)) {
    if (!isRecordingPath(m[0])) continue;
    if (m.index! > at) out.push({ type: 'text', value: text.slice(at, m.index) });
    out.push({ type: 'recording', path: m[0] });
    at = m.index! + m[0].length;
  }
  if (at < text.length || out.length === 0) out.push({ type: 'text', value: text.slice(at) });
  return out;
}
