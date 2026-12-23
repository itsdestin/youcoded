// The composer's view of `window.claude.voice`. Holds no text: words go to the caller
// (`onPartial`/`onFinal`), so the box stays the only source of truth. `supported` is false
// with no `voice` namespace. On a computer this hook opens the mic itself (voice-capture.ts);
// on a phone Android's recogniser owns it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { MIC_REFUSED_SENTENCE } from '../../shared/voice-types';
import type { VoiceEvent, VoiceReadiness } from '../../shared/voice-types';
import { isWorkbenchDocument } from '../workbench-mode';
import { meterLevel, open as openCapture, probe as probeMic, type CaptureHandle } from '../voice-capture';
import { deviceNoun, onConnectionModeChange } from '../platform';
import { quietForMic } from '../components/read-aloud/instance';

export type VoicePhase = 'idle' | 'listening' | 'finishing';

/** Why a dictation ended with no words, from what the microphone actually sent:
 *  no-sound = every slice digital silence; too-quiet = never loud enough to count as speech;
 *  no-words = loud enough, or on a phone where the sound cannot be seen. */
export type VoiceNotice = 'no-sound' | 'too-quiet' | 'no-words';

// Below this (-80 dB) a slice is digital silence: a working mic in a quiet room still hisses
// far above it, even after noise suppression, so only a muted or disconnected input stays under.
const DEAD_RMS = 0.0001;
// Matches voice-worker.ts SPEECH_RMS_FLOOR: quieter sound is never decoded as words.
const ENGINE_SPEECH_RMS = 0.01;
// ~3s of silence (slices arrive ten a second) before the strip warns. Counted in slices, so a
// busy window cannot raise it early.
const SILENT_WARN_SLICES = 30;

interface Options {
  onPartial: (committed: string, tail: string) => void;
  onFinal: (text: string) => void;
}

// Imported, not retyped: main throws this exact sentence when macOS's prompt is declined, and
// the code below compares against it. Messages follow docs/error-message-standards.md.
const REASON_REFUSED = MIC_REFUSED_SENTENCE;
// A function: deviceNoun() is read at call time (a phone backend says "phone").
const reasonNoDevice = () => `No microphone was found on this ${deviceNoun()}.`;
const REASON_GENERAL = 'Voice could not open a microphone.';
// No guess at why the mic stopped (unplugged, switched off, sound-system hiccup look alike).
const REASON_MIC_LOST = 'Voice stopped because the microphone stopped sending sound.';

// Deadline for opening the mic: none of the browser's steps is promised to answer, and a
// hung one blocks every later tap until restart. macOS's permission prompt is answered in
// `bridge.start()`, outside this clock.
const OPEN_DEADLINE_MS = 10_000;

// Counts starts in this window. The host keys sessions by window, so a late-unwinding start
// must not cancel once a newer one has begun: it would end the new dictation.
let latestStartInWindow = 0;

// How long the engine may be silent before we give up. Restarted by each host `heartbeat`, so
// it is not a limit on reply time (a long sentence honestly takes several seconds).
const WATCHDOG_MS = 12_000;

function describe(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Strip Electron's "Error invoking remote method '…': Error:" wrapper off the message.
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
}

/** Turn a failure to open the microphone into words for the "check again" card. */
export function captureFailureReadiness(err: unknown): VoiceReadiness {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError') return { state: 'unavailable', reason: REASON_REFUSED };
  if (name === 'NotFoundError') return { state: 'unavailable', reason: reasonNoDevice() };
  // Unknown cause: say the general thing and append the machine's own words (e.g. Linux with
  // no sound daemon).
  return { state: 'unavailable', reason: `${REASON_GENERAL}\n${name || 'Error'}: ${describe(err)}` };
}

export function useVoiceInput({ onPartial, onFinal }: Options) {
  // Captured once at mount: the workbench's compare panes run composers against different
  // fakes in one page.
  const [bridge] = useState(() => (typeof window !== 'undefined' ? window.claude?.voice : undefined));

  // "A computer whose microphone WE open?" The bridge must offer `sendAudio`/`micAccess` (phones
  // and the remote browser leave both out), and this must not be the workbench, whose fake offers
  // both but must not prompt for a real mic. Use isWorkbenchDocument(): isWorkbenchMode() is
  // compiled out of production and would leave the landing page's demo ungated.
  const [canCapture] = useState(
    () => !!bridge && typeof bridge.sendAudio === 'function' && typeof bridge.micAccess === 'function' && !isWorkbenchDocument(),
  );

  const [readiness, setReadiness] = useState<VoiceReadiness | null>(null);
  // What this computer's hardware says (no mic, access refused). Wins over the host's "ready".
  const [micBlock, setMicBlock] = useState<VoiceReadiness | null>(null);
  // How many presses could not open the mic, so the button can show why on that press (the mount probe is not one).
  const [refused, setRefused] = useState(0);
  const refuse = useCallback((why: VoiceReadiness) => { setMicBlock(why); setRefused((n) => n + 1); }, []);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [level, setLevel] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // The reason a press was turned down before anything listened; the card words that differently.
  const [startFailure, setStartFailure] = useState<string | null>(null);
  // Why the last dictation came back empty (see VoiceNotice). Null when it had words.
  const [notice, setNotice] = useState<VoiceNotice | null>(null);
  // Listening, but only silence so far: warns live, while the person is still talking.
  const [micSilent, setMicSilent] = useState(false);
  const micSilentRef = useRef(false);
  // Refs, not state: they change ten times a second and nothing draws them.
  const peakRmsRef = useRef(0);
  const silentRunRef = useRef(0);

  // Callbacks and phase live in refs so the onEvent subscription is never re-made.
  const cbRef = useRef({ onPartial, onFinal });
  cbRef.current = { onPartial, onFinal };
  const phaseRef = useRef<VoicePhase>('idle');
  const setPhaseBoth = useCallback((p: VoicePhase) => { phaseRef.current = p; setPhase(p); }, []);
  // A start is in flight; blocks a second tap from opening a second mic.
  const startingRef = useRef(false);
  // Set by a release that lands during a start: stop/cancel see no 'listening' phase yet, and
  // without this the start would open the mic with nobody holding the key.
  const abortStartRef = useRef(false);
  const captureRef = useRef<CaptureHandle | null>(null);
  const watchdogRef = useRef<number | null>(null);
  // Set when the watchdog fired, so a late `final` still delivers the words.
  const watchdogFiredRef = useRef(false);

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current !== null) { window.clearTimeout(watchdogRef.current); watchdogRef.current = null; }
  }, []);

  const closeCapture = useCallback(() => {
    captureRef.current?.close();
    captureRef.current = null;
  }, []);

  /** Close the mic the way a STOP should, last words first: `close()` alone discards the
   *  worklet's part-filled bucket and unhandled slices, the end of the sentence. */
  const finishCapture = useCallback((): Promise<void> | null => {
    const cap = captureRef.current;
    if (!cap) return null;   // a phone: Android owns the microphone, nothing here to drain
    captureRef.current = null;
    return cap.finish();
  }, []);

  const armWatchdog = useCallback(() => {
    // Only where heartbeats exist: a phone's recogniser sends none.
    if (!canCapture) return;
    clearWatchdog();
    watchdogRef.current = window.setTimeout(() => {
      watchdogRef.current = null;
      watchdogFiredRef.current = true;
      closeCapture();
      setPhaseBoth('idle');
      setLevel(0);
      // Cancel on the host too, or it refuses the next tap with "already listening". A late `final`
      // may still arrive, so this does not tear down.
      void bridge?.cancel().catch(() => {});
      // Exactly what we observed, no more.
      setError(`Voice stopped responding — nothing came back for ${Math.round(WATCHDOG_MS / 1000)} seconds. The microphone was closed.`);
    }, WATCHDOG_MS);
  }, [bridge, canCapture, clearWatchdog, closeCapture, setPhaseBoth]);

  // Host events and our own mic both come through here.
  const handleEvent = useCallback((e: VoiceEvent) => {
    const idle = phaseRef.current === 'idle' && !startingRef.current;
    switch (e.type) {
      case 'readiness':
        setReadiness(e.readiness);
        break;
      case 'level':
        // Dropped while idle: a stray level would leave the ring glowing.
        if (!idle) setLevel(e.value);
        break;
      case 'heartbeat':
        // Dropped while idle: the host keeps heartbeating an abandoned session, and an armed clock
        // would raise an error card out of nowhere.
        if (idle) break;
        armWatchdog();
        break;
      case 'partial':
        if (idle) break;
        // A partial is proof of life too.
        armWatchdog();
        cbRef.current.onPartial(e.committed, e.tail);
        break;
      case 'final':
        if (idle && !watchdogFiredRef.current) break;
        if (startingRef.current) abortStartRef.current = true;
        // Words arrived after we gave up: clear the error and deliver them.
        if (watchdogFiredRef.current) { watchdogFiredRef.current = false; setError(null); }
        clearWatchdog();
        closeCapture();
        setPhaseBoth('idle');
        setLevel(0);
        micSilentRef.current = false;
        setMicSilent(false);
        cbRef.current.onFinal(e.text);
        // An empty result must say why. A phone can only report "no words".
        if (!e.text.trim()) {
          const peak = peakRmsRef.current;
          setNotice(!canCapture ? 'no-words'
            : peak < DEAD_RMS ? 'no-sound'
            : peak < ENGINE_SPEECH_RMS ? 'too-quiet'
            : 'no-words');
        }
        break;
      case 'error':
        // Not ours while idle: writing out a recording drives the same engine and reports its own failure.
        if (idle) break;
        // An error can arrive while capture is still opening: the late mic must close.
        if (startingRef.current) abortStartRef.current = true;
        clearWatchdog();
        closeCapture();
        watchdogFiredRef.current = false;
        setPhaseBoth('idle');
        setLevel(0);
        setError(e.message);
        micSilentRef.current = false;
        setMicSilent(false);
        break;
    }
  }, [armWatchdog, canCapture, clearWatchdog, closeCapture, setPhaseBoth]);

  // Desktop only: this computer's answer beats the host's.
  const probeMicBlock = useCallback(async (): Promise<VoiceReadiness | null> => {
    if (!canCapture || !bridge?.micAccess) return null;
    const { hasAudioInput, access } = await probeMic(bridge.micAccess);
    if (access === 'denied') return { state: 'unavailable', reason: REASON_REFUSED };
    if (!hasAudioInput) return { state: 'unavailable', reason: reasonNoDevice() };
    return null;
  }, [bridge, canCapture]);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    bridge.status().then((r) => { if (live) setReadiness(r); }).catch((err) => { if (live) setError(describe(err)); });
    probeMicBlock().then((b) => { if (live) setMicBlock(b); }).catch(() => { /* unknown: let the host's answer stand */ });
    const off = bridge.onEvent(handleEvent);
    return () => { live = false; off(); };
  }, [bridge, handleEvent, probeMicBlock]);

  // The box stays on screen when the phone connects to a computer or leaves it, and the answer above was for before.
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const off = onConnectionModeChange(() => {
      bridge.status().then((r) => { if (live) setReadiness(r); }).catch((err) => { if (live) setError(describe(err)); });
    });
    return () => { live = false; off(); };
  }, [bridge]);

  // A blocked mic comes back by itself when a device is plugged in or removed.
  useEffect(() => {
    const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!micBlock || !devices?.addEventListener) return;
    const look = () => { void probeMicBlock().then(setMicBlock).catch(() => { /* benign: keep the current card */ }); };
    devices.addEventListener('devicechange', look);
    return () => devices.removeEventListener('devicechange', look);
  }, [micBlock, probeMicBlock]);

  // Nothing outlives the component: close the mic AND cancel the host session, whose silence
  // stop only runs on arriving sound.
  useEffect(() => () => {
    clearWatchdog();
    closeCapture();
    // A start in flight unwinds itself as a cancel.
    if (startingRef.current) abortStartRef.current = true;
    else if (phaseRef.current !== 'idle') void bridge?.cancel().catch(() => {});
  }, [bridge, clearWatchdog, closeCapture]);

  // Elapsed seconds while listening.
  useEffect(() => {
    if (phase !== 'listening') { setSeconds(0); return; }
    const t0 = Date.now();
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => window.clearInterval(id);
  }, [phase]);

  const start = useCallback(async () => {
    if (!bridge || phaseRef.current !== 'idle' || startingRef.current) return;
    startingRef.current = true;
    abortStartRef.current = false;
    quietForMic();
    latestStartInWindow += 1;
    const myStart = latestStartInWindow;
    /** Undo the host's half of THIS start — unless a newer one owns it now. */
    const undoHostStart = async () => {
      if (latestStartInWindow !== myStart) return;
      try { await bridge.cancel(); } catch { /* the host is already idle */ }
    };
    setError(null);
    setStartFailure(null);
    setNotice(null);
    peakRmsRef.current = 0;
    silentRunRef.current = 0;
    micSilentRef.current = false;
    setMicSilent(false);
    watchdogFiredRef.current = false;
    try {
      try {
        // Host first even on a computer: on macOS `voice:start` raises the permission prompt, and
        // asking for audio before it is answered crashes the app.
        await bridge.start();
      } catch (err) {
        const reason = describe(err);
        // A refusal goes on the "check again" card, not "voice stopped" (whose only action is OK).
        if (reason === MIC_REFUSED_SENTENCE) {
          refuse({ state: 'unavailable', reason });
          return;
        }
        setError(reason);
        setStartFailure(reason);
        return;
      }

      // Released already? Never open the mic (on a phone the host call was the mic).
      if (abortStartRef.current) { await undoHostStart(); return; }

      // On a phone the bridge call IS the microphone.
      if (canCapture) {
        let handle: CaptureHandle | null = null;
        const opening = openCapture((chunk, rms) => {
          // Loudness goes with the samples: main decides the two-quiet-seconds auto close.
          bridge.sendAudio?.(chunk, rms);
          // Meter driven locally so the ring answers without a round trip.
          handleEvent({ type: 'level', value: meterLevel(rms) });
          // A muted mic still sends slices, all zero. State only changes when the answer does.
          if (rms > peakRmsRef.current) peakRmsRef.current = rms;
          if (rms >= DEAD_RMS) {
            silentRunRef.current = 0;
            if (micSilentRef.current) { micSilentRef.current = false; setMicSilent(false); }
          } else {
            silentRunRef.current += 1;
            if (silentRunRef.current >= SILENT_WARN_SLICES && !micSilentRef.current) {
              micSilentRef.current = true;
              setMicSilent(true);
            }
          }
        }, () => {
          // Only this dictation's mic counts, not a late one from a timed-out open.
          if (!handle || captureRef.current !== handle) return;
          captureRef.current = null;   // already closed by voice-capture
          setError(REASON_MIC_LOST);
          // Finish like Stop, not Cancel: words already heard still land.
          void stopRef.current();
        });
        let deadline: number | undefined;
        try {
          handle = await Promise.race([
            opening,
            new Promise<never>((_, reject) => {
              deadline = window.setTimeout(() => {
                const err = new Error(`The microphone did not open within ${OPEN_DEADLINE_MS / 1000} seconds.`);
                err.name = 'TimeoutError';
                reject(err);
              }, OPEN_DEADLINE_MS);
            }),
          ]);
          captureRef.current = handle;
        } catch (err) {
          // The deadline won; close the mic if the open finishes later.
          opening.then((late) => { if (captureRef.current !== late) late.close(); }, () => {});
          // Mic would not open: cancel on the host and show "check again", not "voice stopped".
          await undoHostStart();
          refuse(captureFailureReadiness(err));
          return;
        } finally {
          window.clearTimeout(deadline);
        }
      }

      // Released while the mic was opening.
      if (abortStartRef.current) {
        closeCapture();
        await undoHostStart();
        return;
      }

      // Only now: the strip says "Listening" when something is actually listening.
      setPhaseBoth('listening');
      // Watchdog NOT armed here: it measures silence after the engine has answered. Armed at start
      // it becomes a load timer far shorter than the host's model-load deadline.
    } finally {
      startingRef.current = false;
    }
  }, [armWatchdog, bridge, canCapture, handleEvent, refuse, setPhaseBoth]);

  const stop = useCallback(async () => {
    // A release mid-start leaves its mark; the mic was never open, so it unwinds as a cancel.
    if (startingRef.current) { abortStartRef.current = true; return; }
    if (!bridge || phaseRef.current !== 'listening') return;
    // "Finishing" shows at once; the drain happens behind it.
    setPhaseBoth('finishing');
    setLevel(0);
    const draining = finishCapture();
    if (draining) await draining;
    // Not armed here: the last pass is variable-length and heartbeats arm it.
    try { await bridge.stop(); } catch (err) { clearWatchdog(); setPhaseBoth('idle'); setError(describe(err)); }
  }, [armWatchdog, bridge, clearWatchdog, finishCapture, setPhaseBoth]);

  // For the mic's "lost" callback, created inside `start` before `stop` is in scope.
  const stopRef = useRef(stop);
  stopRef.current = stop;

  const cancel = useCallback(async () => {
    // Called off means called off: a `final` still on its way after a give-up is not delivered either.
    watchdogFiredRef.current = false;
    if (startingRef.current) { abortStartRef.current = true; return; }
    if (!bridge || phaseRef.current === 'idle') return;
    clearWatchdog();
    closeCapture();
    micSilentRef.current = false;
    setMicSilent(false);
    setPhaseBoth('idle'); setLevel(0);
    try { await bridge.cancel(); } catch (err) { setError(describe(err)); }
  }, [bridge, clearWatchdog, closeCapture, setPhaseBoth]);

  const download = useCallback(async () => {
    if (!bridge) return;
    setError(null);
    try { await bridge.download(); } catch (err) { setError(describe(err)); }
  }, [bridge]);

  const cancelDownload = useCallback(async () => {
    try { await bridge?.cancelDownload(); } catch (err) { setError(describe(err)); }
  }, [bridge]);

  /** Answers whether the mic can listen now. */
  const recheck = useCallback(async (): Promise<boolean> => {
    if (!bridge) return false;
    setError(null);
    try {
      // Re-probe: the mic or the OS permission may have changed.
      const block = await probeMicBlock();
      setMicBlock(block);
      const next = await bridge.status();
      setReadiness(next);
      return !block && next.state === 'ready';
    } catch (err) { setError(describe(err)); return false; }
  }, [bridge, probeMicBlock]);

  // Clears a stop error or a "nothing was heard" notice.
  const clearError = useCallback(() => { setError(null); setNotice(null); }, []);

  return {
    supported: !!bridge,
    // The hardware's verdict beats the model folder's.
    readiness: micBlock ?? readiness,
    micBlocked: micBlock !== null,
    phase, level, seconds, error, notice, micSilent, refused, startFailed: error !== null && error === startFailure, start, stop, cancel, download, cancelDownload, recheck, clearError,
  };
}
