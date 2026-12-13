// The composer's recorder (card 267 task 10, design §10): Attach a recording → talk → Stop → the file is saved in the chat's project folder and attached.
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

export type RecordingProblem = 'too-short' | 'limit' | 'mic' | 'save' | 'no-written-copy' | 'lost';
export interface SavedRecording { path: string; name: string; durationSec: number; writtenCopy?: string }
export interface RecorderDeps { openMic: OpenMic; transcribe: (slices: readonly ArrayBuffer[]) => Promise<Written>; now: () => number }

interface Options {
  sessionId: string;
  delivery: RecordingDelivery;
  onAttach: (r: SavedRecording) => void;
  /** `detail` is the computer's own sentence when there is one. */
  onProblem: (kind: RecordingProblem, detail?: string) => void;
  deps?: RecorderDeps;
}
export type RecorderPhase = 'idle' | 'recording' | 'saving';

const defaultDeps = (): RecorderDeps => ({
  openMic: openRecordingMic,
  transcribe: (slices) => transcribeSlices((window as any).claude.voice, slices),
  now: Date.now,
});

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function useRecorder({ sessionId, delivery, onAttach, onProblem, deps }: Options) {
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
  const live = useRef({ sessionId, delivery, onAttach, onProblem });
  live.current = { sessionId, delivery, onAttach, onProblem };
  const d = useRef(deps ?? defaultDeps());
  const stopRef = useRef<(auto?: 'limit' | 'lost') => Promise<void>>(async () => {});

  const available = !!bridge && bridge.recordingAvailable === true && typeof bridge.saveRecording === 'function';

  const reset = useCallback(() => { slices.current = []; setLevel(0); setSeconds(0); silentRun.current = 0; silentShown.current = false; setMicSilent(false); }, []);

  const start = useCallback(async () => {
    if (!available || phaseRef.current !== 'idle' || startingRef.current) return;
    startingRef.current = true;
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
      capture.current = handle;
      setBoth('recording');
    } catch (err) {
      const r = captureFailureReadiness(err);
      live.current.onProblem('mic', r.state === 'unavailable' ? r.reason.split('\n')[0] : undefined);
    } finally { startingRef.current = false; }
  }, [available, reset, setBoth]);

  const stop = useCallback(async (auto?: 'limit' | 'lost') => {
    if (phaseRef.current !== 'recording') return;
    setBoth('saving'); setLevel(0);
    const cap = capture.current; capture.current = null;
    // finish(), not close(): the last words still in the browser's pipeline come out first (the same fix voice typing has).
    try { await cap?.finish(); } catch { /* already gone */ }
    const taken = slices.current; slices.current = [];
    const { onAttach: attach, onProblem: problem, delivery: how } = live.current;
    try {
      const wav = slicesToWav(taken);
      if (wavSeconds(wav) < MIN_SECONDS) { problem('too-short'); return; }
      const saved = await bridge!.saveRecording(live.current.sessionId, toBase64(wav));
      if (!saved.ok) { problem('save', saved.error); return; }
      rememberRecording(saved.path, wav);
      let writtenCopy: string | undefined;
      if (how === 'written-copy') {
        const w = await d.current.transcribe(taken).catch((e): Written => ({ ok: false, reason: 'failed', detail: String(e?.message ?? e) }));
        if (w.ok) writtenCopy = w.text.trim() || undefined; else problem('no-written-copy', w.reason);
      }
      attach({ path: saved.path, name: saved.name, durationSec: saved.durationSec, ...(writtenCopy ? { writtenCopy } : {}) });
      if (auto === 'limit') problem('limit');
      else if (auto === 'lost') problem('lost');
    } finally { setBoth('idle'); setSeconds(0); setMicSilent(false); silentShown.current = false; }
  }, [bridge, setBoth]);
  stopRef.current = stop;

  const cancel = useCallback(() => {
    if (phaseRef.current === 'idle') return;
    capture.current?.close(); capture.current = null;
    slices.current = [];
    setBoth('idle'); reset();
  }, [reset, setBoth]);

  // Nothing may outlive the composer: an unmounted composer with an open microphone is a recording light nobody can turn off.
  useEffect(() => () => { capture.current?.close(); capture.current = null; }, []);

  return { available, phase, level, seconds, micSilent, start, stop: () => stop(), cancel };
}
