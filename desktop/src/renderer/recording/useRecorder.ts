// The composer's recorder: Attach a recording → talk → Stop → the file is saved in the chat's project folder and attached.
//
// WHY it is its own hook and not part of useVoiceInput: voice typing turns speech into words in the box and owns the engine's one session; a recording keeps
// the sound. They share the microphone code (voice-capture.ts) and, afterwards, the engine (transcribe.ts), nothing else.
import { useCallback, useEffect, useRef, useState } from 'react';
import { meterLevel } from '../voice-capture';
import type { CaptureHandle } from '../voice-capture';
import { captureFailureReadiness } from '../hooks/useVoiceInput';
import { openRecordingMic, type OpenMic } from './mic';
import { quietForMic } from '../components/read-aloud/instance';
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
  /** `sessionId`: the chat the recording was made in, which is not always the one on screen. */
  onAttach: (r: SavedRecording, sessionId: string) => void;
  /** `detail` is the computer's own sentence when there is one. */
  onProblem: (kind: RecordingProblem, detail?: string) => void;
  deps?: RecorderDeps;
  /** True while something else holds the microphone (voice typing listening): a recording must not start then. */
  blocked?: boolean;
}
export type RecorderPhase = 'idle' | 'recording' | 'saving';
/** A finished recording on its way to disk. Kept in memory when saving fails, so the speech is not lost. */
interface Job { where: string; wav: Uint8Array; taken: ArrayBuffer[] | null; auto?: 'limit' | 'lost'; error?: string; retried?: boolean }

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
  // Bumped by every cancel (and by leaving while the microphone opens), so an open that was under way knows it was called off.
  const epoch = useRef(0);
  // The chat the recording was started in, and how that chat is sent it: both hold whatever is on screen when it ends.
  const pinned = useRef(sessionId);
  const pinnedDelivery = useRef(delivery);
  const d = useRef(deps ?? defaultDeps());
  const stopRef = useRef<(auto?: 'limit' | 'lost') => Promise<void>>(async () => {});

  const available = !!bridge && bridge.recordingAvailable === true && typeof bridge.saveRecording === 'function';

  const reset = useCallback(() => { slices.current = []; setLevel(0); setSeconds(0); silentRun.current = 0; silentShown.current = false; setMicSilent(false); }, []);

  const start = useCallback(async () => {
    if (!available || live.current.blocked || phaseRef.current !== 'idle' || startingRef.current) return;
    startingRef.current = true;
    quietForMic();
    const mine = epoch.current;
    pinned.current = live.current.sessionId;
    pinnedDelivery.current = live.current.delivery;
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
  // A list: a second failure in the same chat (a full disk) must not replace the first one's sound.
  const [unsavedJobs, setUnsavedJobs] = useState<Record<string, Job[]>>({});
  const forget = useCallback((gone: Job) => setUnsavedJobs((m) => ({ ...m, [gone.where]: (m[gone.where] ?? []).filter((j) => j !== gone) })), []);

  /** Save, write out, attach. A save that fails (answered or thrown) keeps the job. */
  const persist = useCallback(async (job: Job) => {
    const { where, wav, auto } = job;
    let taken = job.taken;
    const { onAttach: attach, onProblem: problem } = live.current;
    // A rejected call (the connection to the computer dropped) is tried once more by itself. A refusal the computer
    // answers with is final.
    const save = () => bridge!.saveRecording(where, wav);
    const saved = await save().catch(() => save()).catch((e) => ({ ok: false as const, error: String((e as Error)?.message ?? e) }));
    if (!saved.ok) {
      // A retry that fails goes back ahead of newer ones: it is the one the person is looking at.
      const kept = { ...job, error: saved.error, retried: false };
      setUnsavedJobs((m) => ({ ...m, [where]: job.retried ? [kept, ...(m[where] ?? [])] : [...(m[where] ?? []), kept] }));
      return;
    }
    rememberRecording(saved.path, wav);
    let writtenCopy: string | undefined;
    if (taken) {
      const w = await d.current.transcribe(taken).catch((e): Written => ({ ok: false, reason: 'failed', detail: String(e?.message ?? e) }));
      taken = null;
      if (w.ok) writtenCopy = w.text.trim() || undefined; else problem('no-written-copy', w.reason);
    }
    attach({ path: saved.path, name: saved.name, durationSec: saved.durationSec, ...(writtenCopy ? { writtenCopy } : {}) }, where);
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
      if (pinnedDelivery.current !== 'written-copy') taken = null;
      if (wavSeconds(wav) < MIN_SECONDS) { live.current.onProblem('too-short'); return; }
      await persist({ where, wav, taken, auto });
    } finally { finishSaving(); }
  }, [finishSaving, persist, setBoth]);
  stopRef.current = stop;

  const cancel = useCallback(() => {
    epoch.current++;
    // After Stop there is nothing to call off: a recording is only ever discarded while it is still being made.
    if (phaseRef.current !== 'recording') return;
    capture.current?.close(); capture.current = null;
    slices.current = [];
    setBoth('idle'); reset();
  }, [reset, setBoth]);

  // Leaving the chat, or the message box going away, ends the recording the way Stop does: what was said is kept for
  // its own chat, and no microphone stays open. One still opening has nothing yet, so it is called off.
  const leave = useCallback(() => { if (startingRef.current) epoch.current++; void stopRef.current(); }, []);
  useEffect(() => { if (pinned.current !== sessionId) leave(); }, [sessionId, leave]);
  useEffect(() => leave, [leave]);

  const job = unsavedJobs[sessionId]?.[0];
  const retry = useCallback(async () => {
    if (!job || phaseRef.current !== 'idle') return;
    forget(job);
    pinned.current = job.where;
    setBoth('saving');
    try { await persist({ ...job, retried: true }); } finally { finishSaving(); }
  }, [job, forget, setBoth, persist, finishSaving]);
  const discard = useCallback(() => { if (job) forget(job); }, [job, forget]);
  const unsaved = job ? { error: job.error ?? '' } : null;

  return { available, phase, level, seconds, micSilent, unsaved, retry, discard, start, stop: () => stop(), cancel };
}
