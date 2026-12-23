// The composer's recorder: Attach a recording → talk → Stop → the file is saved in the chat's project folder and attached.
//
// WHY it is its own hook and not part of useVoiceInput: voice typing turns speech into words in the box and owns the engine's one session; a recording keeps
// the sound. They share the microphone code (voice-capture.ts) and, afterwards, the engine (transcribe.ts), nothing else.
import { useCallback, useEffect, useRef, useState } from 'react';
import { meterLevel } from '../voice-capture';
import type { CaptureHandle } from '../voice-capture';
import { captureFailureReadiness } from '../hooks/useVoiceInput';
import { openRecordingMic, type OpenMic } from './mic';
import { slicesToWav, wavSeconds } from './wav';
import { transcribeSlices, type Written } from './transcribe';
import { rememberRecording } from './recent';
import type { RecordingDelivery } from './copy';
import type { MediaBridge } from '../../shared/media-types';

export const MAX_RECORDING_SECONDS = 600;
/** Under this a press of Stop is a slip, not a message. */
const MIN_SECONDS = 0.5;
const DEAD_RMS = 0.0001;
const SILENT_WARN_SLICES = 30;

export type RecordingProblem = 'too-short' | 'limit' | 'mic' | 'no-written-copy' | 'lost';
export interface SavedRecording { path: string; name: string; durationSec: number; writtenCopy?: string }
export interface RecorderDeps { openMic: OpenMic; transcribe: (slices: readonly ArrayBuffer[]) => Promise<Written>; now: () => number }

interface Options {
  sessionId: string;
  delivery: RecordingDelivery;
  onAttach: (r: SavedRecording) => void;
  /** `detail` is the computer's own sentence when there is one. */
  onProblem: (kind: RecordingProblem, detail?: string) => void;
  deps?: RecorderDeps;
  /** True while something else holds the microphone (voice typing listening): a recording must not start then. */
  blocked?: boolean;
}
export type RecorderPhase = 'idle' | 'recording' | 'saving';
/** A finished recording on its way to disk. Kept in memory when saving fails, so the speech is not lost. */
interface Job { where: string; wav: Uint8Array; taken: ArrayBuffer[] | null; auto?: 'limit' | 'lost'; error?: string }

const defaultDeps = (): RecorderDeps => ({
  openMic: openRecordingMic,
  transcribe: (slices) => transcribeSlices((window as any).claude.voice, slices),
  now: Date.now,
});

export function useRecorder({ sessionId, delivery, onAttach, onProblem, deps, blocked = false }: Options) {
  const [bridge] = useState(() => (typeof window !== 'undefined' ? (window as any).claude?.media as MediaBridge | undefined : undefined));
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [level, setLevel] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const [micSilent, setMicSilent] = useState(false);
  const phaseRef = useRef<RecorderPhase>('idle');
  const setBoth = useCallback((p: RecorderPhase) => { phaseRef.current = p; setPhase(p); }, []);
  const slices = useRef<ArrayBuffer[]>([]);
  const capture = useRef<CaptureHandle | null>(null);
  const silentRun = useRef(0);
  const silentShown = useRef(false);
  const startingRef = useRef(false);
  // Latest props live in refs so the long-lived microphone callbacks never act on a stale chat or delivery.
  const live = useRef({ sessionId, delivery, onAttach, onProblem, blocked });
  live.current = { sessionId, delivery, onAttach, onProblem, blocked };
  // Bumped by every cancel (and by leaving the chat or the page); anything that was already under way compares it to know it was called off.
  const epoch = useRef(0);
  // The chat the recording was started in: it belongs to that chat whatever is on screen when it ends.
  const pinned = useRef(sessionId);
  const d = useRef(deps ?? defaultDeps());
  const stopRef = useRef<(auto?: 'limit' | 'lost') => Promise<void>>(async () => {});

  const available = !!bridge && bridge.recordingAvailable === true && typeof bridge.saveRecording === 'function';

  const reset = useCallback(() => { slices.current = []; setLevel(0); setSeconds(0); silentRun.current = 0; silentShown.current = false; setMicSilent(false); }, []);

  const start = useCallback(async () => {
    if (!available || live.current.blocked || phaseRef.current !== 'idle' || startingRef.current) return;
    startingRef.current = true;
    const mine = epoch.current;
    pinned.current = live.current.sessionId;
    reset();
    try {
      const handle = await d.current.openMic((chunk, rms) => {
        if (phaseRef.current !== 'recording') return;
        slices.current.push(chunk);
        setLevel(meterLevel(rms));
        const n = slices.current.length;
        if (n % 5 === 0) setSeconds(Math.floor(n / 10));
        // Only touched when the answer CHANGES, as in voice typing: a muted microphone still sends slices, all silent.
        if (rms >= DEAD_RMS) { silentRun.current = 0; if (silentShown.current) { silentShown.current = false; setMicSilent(false); } }
        else if (++silentRun.current >= SILENT_WARN_SLICES && !silentShown.current) { silentShown.current = true; setMicSilent(true); }
        if (n >= MAX_RECORDING_SECONDS * 10) void stopRef.current('limit');
      }, () => { void stopRef.current('lost'); });
      // Called off (Cancel, another chat, the composer going away) while the microphone was still opening: close it now that it exists.
      if (epoch.current !== mine) { handle.close(); return; }
      capture.current = handle;
      setBoth('recording');
    } catch (err) {
      const r = captureFailureReadiness(err);
      live.current.onProblem('mic', r.state === 'unavailable' ? r.reason.split('\n')[0] : undefined);
    } finally { startingRef.current = false; }
  }, [available, reset, setBoth]);

  // By chat: a recording that could not be saved waits in its own chat for Try again or Discard.
  const [unsavedJobs, setUnsavedJobs] = useState<Record<string, Job>>({});
  const forget = useCallback((where: string) => setUnsavedJobs(({ [where]: _gone, ...rest }) => rest), []);

  // Finished while another chat was on screen: held for the chat it belongs to.
  const [waiting, setWaiting] = useState<Record<string, SavedRecording[]>>({});

  /** Save, write out, attach. A save that fails (answered or thrown) keeps the job. */
  const persist = useCallback(async (job: Job) => {
    const { where, wav, auto } = job;
    let taken = job.taken;
    const mine = epoch.current;
    const { onProblem: problem } = live.current;
    // A rejected call (the connection to the computer dropped) is tried once more by itself. A refusal the computer
    // answers with is final.
    const save = () => bridge!.saveRecording(where, wav);
    const saved = await save().catch(() => save()).catch((e) => ({ ok: false as const, error: String((e as Error)?.message ?? e) }));
    if (!saved.ok) { setUnsavedJobs((m) => ({ ...m, [where]: { ...job, error: saved.error } })); return; }
    /** Called off part way (the message box went away): the file is not wanted. A recording that was waiting for Try again
     *  goes back to waiting, so it is never lost that way. */
    const calledOff = () => {
      if (epoch.current === mine) return false;
      void bridge!.deleteRecording(where, saved.path).catch(() => {}); // benign: deleting a recording nobody wants any more; a leftover is harmless
      if (job.error !== undefined) setUnsavedJobs((m) => ({ ...m, [where]: job }));
      return true;
    };
    if (calledOff()) return;
    rememberRecording(saved.path, wav);
    let writtenCopy: string | undefined;
    if (taken) {
      const w = await d.current.transcribe(taken).catch((e): Written => ({ ok: false, reason: 'failed', detail: String(e?.message ?? e) }));
      taken = null;
      if (calledOff()) return;
      if (w.ok) writtenCopy = w.text.trim() || undefined; else problem('no-written-copy', w.reason);
    }
    const done = { path: saved.path, name: saved.name, durationSec: saved.durationSec, ...(writtenCopy ? { writtenCopy } : {}) };
    // One message box serves every chat: attach only while its own chat is the one on screen.
    if (live.current.sessionId === where) live.current.onAttach(done);
    else setWaiting((m) => ({ ...m, [where]: [...(m[where] ?? []), done] }));
    if (auto === 'limit') problem('limit');
    else if (auto === 'lost') problem('lost');
  }, [bridge]);

  const finishSaving = useCallback(() => { setBoth('idle'); setSeconds(0); setMicSilent(false); silentShown.current = false; }, [setBoth]);

  const stop = useCallback(async (auto?: 'limit' | 'lost') => {
    if (phaseRef.current !== 'recording') return;
    setBoth('saving'); setLevel(0);
    const cap = capture.current; capture.current = null;
    // finish(), not close(): the last words still in the browser's pipeline come out first (the same fix voice typing has).
    try { await cap?.finish(); } catch { /* benign: already gone */ }
    const where = pinned.current;
    let taken: ArrayBuffer[] | null = slices.current; slices.current = [];
    try {
      const wav = slicesToWav(taken);
      // Release the slices once unneeded: the WAV already holds the same 19 MB of sound.
      if (live.current.delivery !== 'written-copy') taken = null;
      if (wavSeconds(wav) < MIN_SECONDS) { live.current.onProblem('too-short'); return; }
      await persist({ where, wav, taken, auto });
    } finally { finishSaving(); }
  }, [finishSaving, persist, setBoth]);
  stopRef.current = stop;

  const cancel = useCallback(() => {
    epoch.current++;
    // While a save is already under way (phase 'saving') the epoch above makes it delete its own file; there is no microphone left to close.
    if (phaseRef.current === 'idle') return;
    capture.current?.close(); capture.current = null;
    slices.current = [];
    if (phaseRef.current === 'recording') { setBoth('idle'); reset(); }
  }, [reset, setBoth]);

  // One reading at a time, as elsewhere: moving to another chat calls a running recording off and saves nothing. One
  // already stopped and saving is finished: the person meant to keep it.
  useEffect(() => { if (pinned.current !== sessionId && (phaseRef.current === 'recording' || startingRef.current)) cancel(); }, [sessionId, cancel]);
  // WHY a step behind (`shown`): on the switch itself the message box is still loading that chat's draft, which would
  // replace anything attached in the same pass.
  const [shown, setShown] = useState(sessionId);
  useEffect(() => { setShown(sessionId); }, [sessionId]);
  useEffect(() => {
    const due = shown === sessionId ? waiting[shown] : undefined;
    if (!due) return;
    setWaiting(({ [shown]: _gone, ...rest }) => rest);
    for (const r of due) live.current.onAttach(r);
  }, [shown, sessionId, waiting]);
  // Nothing may outlive the composer: an unmounted composer with an open microphone is a recording light nobody can turn off.
  useEffect(() => () => { epoch.current++; capture.current?.close(); capture.current = null; }, []);

  const job = unsavedJobs[sessionId];
  const retry = useCallback(async () => {
    if (!job || phaseRef.current !== 'idle') return;
    forget(job.where);
    pinned.current = job.where;
    setBoth('saving');
    try { await persist(job); } finally { finishSaving(); }
  }, [job, forget, setBoth, persist, finishSaving]);
  const discard = useCallback(() => { if (job) forget(job.where); }, [job, forget]);
  const unsaved = job ? { error: job.error ?? '' } : null;

  return { available, phase, level, seconds, micSilent, unsaved, retry, discard, start, stop: () => stop(), cancel };
}
