// The composer's side of recordings: the recorder wired to the attachments row and toasts, and the written copies
// added to a message as it is sent. Its own file so InputBar (at its size limit) only calls it.
import { useCallback, useEffect, useRef } from 'react';
import { useRecorder, type RecordingProblem, type RecorderDeps, type SavedRecording } from './useRecorder';
import { deliveryFor, writtenCopyBlock } from './copy';
import { addToStoredDraft } from '../components/composer-draft-recovery';
import { readWrittenCopy, keepWrittenCopy, forgetWrittenCopy } from './written-copies';

interface Attachment { path: string; name: string; isImage: boolean }

// Outside the hook: a message box can go away and come back while its recording is still waiting in the draft.
// The files a recorder here just made: only these are deleted when taken out of the message box (never a file the person attached themselves).
const made = new Set<string>();

/** The sentences a person can be shown. Each says what is known and nothing about a cause the app has not seen. */
function recordingProblemCopy(kind: RecordingProblem, detail?: string): string {
  switch (kind) {
    case 'too-short': return 'That recording was too short, so it was not attached.';
    case 'limit': return 'The recording stopped at 10 minutes. What was recorded is attached.';
    case 'lost': return 'The microphone stopped sending sound, so the recording ended there. What was recorded is attached.';
    case 'mic': return detail ?? 'The microphone could not be opened.';
    case 'no-written-copy':
      return detail === 'not-ready' ? 'The recording is attached, but this assistant cannot hear sound and the built-in speech to text is not set up yet, so it will not know what was said.'
        : detail === 'unsupported' ? 'The recording is attached, but this assistant cannot hear sound and this device cannot write the recording out, so it will not know what was said.'
        : 'The recording is attached, but it could not be written out for this assistant, so it will not know what was said.';
  }
}

export function useComposerRecording(o: {
  sessionId: string; provider: string | undefined;
  addAttachment: (a: Attachment) => void; onToast?: (m: string) => void;
  /** For a recording that ended after the box moved on to another chat: put it in that chat's unsent draft. */
  addToDraft: (sessionId: string, path: string) => void;
  /** Whether the chat's model is known to take sound. Nothing says so today, so it is left undefined and every chat gets the written copy. */
  modelHearsSound?: boolean;
  /** True while voice typing is listening: a recording must not start then. */
  blocked?: boolean;
  deps?: RecorderDeps;
}) {
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const delivery = deliveryFor({ provider: o.provider ?? 'claude-code', modelHearsSound: o.modelHearsSound });
  const live = useRef(o); live.current = o;
  const onAttach = useCallback((r: SavedRecording, where: string) => {
    made.add(r.path);
    if (r.writtenCopy) keepWrittenCopy(r.path, r.writtenCopy);
    if (!mounted.current) addToStoredDraft(where, { text: '', attachments: [r.path] });
    else if (where !== live.current.sessionId) live.current.addToDraft(where, r.path);
    else live.current.addAttachment({ path: r.path, name: r.name, isImage: false });
  }, []);
  const onProblem = useCallback((k: RecordingProblem, d?: string) => live.current.onToast?.(recordingProblemCopy(k, d)), []);
  const rec = useRecorder({ sessionId: o.sessionId, delivery, onAttach, onProblem, deps: o.deps, blocked: o.blocked });
  /** A recording taken out of the message box before it was sent: its file goes too. */
  const discardRecording = useCallback((path: string) => {
    forgetWrittenCopy(path);
    if (!made.delete(path)) return;
    void (window as any).claude?.media?.deleteRecording?.(live.current.sessionId, path)?.catch?.(() => {}); // benign: deleting an unused recording file; a leftover is harmless
  }, []);
  /** The message with the written copy of every attached recording after it (only for the chats that are not sent the sound itself). */
  const withWrittenCopies = useCallback((text: string, files: readonly Attachment[]): string => {
    // WHY the includes: a message handed back to the box after a failed send already holds its line.
    const blocks = files.map((f) => readWrittenCopy(f.path)).filter((w): w is string => !!w).map(writtenCopyBlock).filter((b) => !text.includes(b));
    return blocks.length ? `${text.replace(/\s+$/, '')}${text.trim() ? '\n\n' : ''}${blocks.join('\n\n')}` : text;
  }, []);
  return { rec, withWrittenCopies, discardRecording };
}
