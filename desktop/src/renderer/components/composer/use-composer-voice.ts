// Voice dictation for the message box.
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { useVoiceInput } from '../../hooks/useVoiceInput';

/** Dictation into the draft, and the hold-Space walkie-talkie that drives it. The draft stays the one source of truth. */
export function useComposerVoice({ setText, textRef, inputRef, recordingRef }: {
  setText: (update: React.SetStateAction<string>) => void;
  textRef: React.MutableRefObject<string>;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  /** True while a recording holds the microphone. A ref: the recorder is set up after this hook. */
  recordingRef?: React.RefObject<boolean>;
}) {
  // Voice prompting. The draft stays the one source of truth: `text` holds typed plus SETTLED words; `voiceTail`
  // is the engine's newest few, still liable to change, drawn grey in the mirror and appended to the textarea
  // value so both layers measure the same height. `voiceBaseRef` is the draft when the mic opened; every partial
  // replaces everything after it, so a rewritten word leaves no stale copy.
  const [voiceTail, setVoiceTail] = useState('');
  const voiceBaseRef = useRef('');
  const voice = useVoiceInput({
    onPartial: (committed, tail) => {
      setText(voiceBaseRef.current + committed);
      setVoiceTail(tail ? (committed ? ' ' : '') + tail : '');
    },
    onFinal: (final) => {
      setVoiceTail('');
      // Q-4: the text waits in the box with the caret at the end — nothing is
      // sent until the user presses Send.
      const next = voiceBaseRef.current + final + (final ? ' ' : '');
      setText(next);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
      });
    },
  });
  // Dictation that ends without a `final` (an error, the give-up clock, a failed stop) leaves grey words behind:
  // they become ordinary text, or each keystroke would add another copy of them to the draft.
  useEffect(() => {
    if (voice.phase !== 'idle' || !voiceTail) return;
    setText((prev) => prev + voiceTail);
    setVoiceTail('');
  }, [voice.phase, voiceTail, setText]);
  // Also read by `send`, which cannot depend on the phase without rebuilding on every partial.
  const voicePhaseRef = useRef(voice.phase);
  voicePhaseRef.current = voice.phase;
  const startVoice = useCallback(() => {
    // While the last words are still on their way, the box (grey words included) must not become the new base:
    // the final result would be added on top of them.
    if (voicePhaseRef.current !== 'idle') return;
    // The textarea is the truth here, not React state: a keystroke from a
    // fraction of a second ago may not have reached state yet. (There is no
    // space to take back — a space bar held for the walkie-talkie never types
    // one in the first place. See the gesture note below.)
    const cur = inputRef.current?.value ?? textRef.current;
    // Dictation continues the draft: a typed half-sentence keeps its place and
    // the spoken words follow after one space.
    voiceBaseRef.current = cur.trim() ? cur.replace(/\s*$/, ' ') : '';
    setText(voiceBaseRef.current);
    void voice.start();
  }, [voice.start]); // eslint-disable-line react-hooks/exhaustive-deps -- reads the draft through the textarea on purpose
  // Press and hold space in any box for walkie-talkie dictation. One space is deferred until release or another
  // key; a mature hold starts dictation. The hold is tracked here (Linux Electron does not reliably mark
  // event.repeat); commit before the next character so fast typing cannot reorder the space.
  const SPACE_HOLD_MS = 350;
  const spaceHoldTimer = useRef<number | null>(null);
  const spaceHeld = useRef(false);
  /** Type the space a pending hold swallowed, at the caret. */
  const commitPendingSpace = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const at = el.selectionStart ?? el.value.length;
    const to = el.selectionEnd ?? at;
    // WHY: insert the space and place the caret before the browser inserts
    // the next character; a deferred frame can overwrite newer input's caret.
    el.setRangeText(' ', at, to, 'end');
    setText(el.value);
  }, []);
  /** Call off the countdown; answers whether one was actually running. */
  const cancelSpaceHold = useCallback(() => {
    if (spaceHoldTimer.current === null) return false;
    window.clearTimeout(spaceHoldTimer.current);
    spaceHoldTimer.current = null;
    return true;
  }, []);
  const voiceCanStart = voice.supported && voice.readiness?.state === 'ready' && voice.phase === 'idle';
  const voiceListening = voice.phase === 'listening';
  // Read by the window-level key handler further down, which is installed once
  // and must not be torn down and rebuilt every time the mic's phase changes.
  const voiceListeningRef = useRef(false);
  voiceListeningRef.current = voiceListening;
  const voiceStopRef = useRef(voice.stop);
  voiceStopRef.current = voice.stop;
  // Read by `send`, for the same reason voiceListeningRef exists.
  const voiceCancelRef = useRef(voice.cancel);
  voiceCancelRef.current = voice.cancel;

  // Writes held back while the last words are on their way.
  const afterWords = useRef<Array<() => void>>([]);
  useEffect(() => { if (voice.phase === 'idle' && !voiceTail) afterWords.current.splice(0).forEach((write) => write()); }, [voice.phase, voiceTail]);
  /** Another chat: a held write belongs to the one left behind. */
  const dropHeldWrites = useCallback(() => { afterWords.current = []; }, []);

  /** Everything else that writes to the box goes through here: dictation replaces whatever follows where it began.
   *  While listening it ends, keeping the words shown (grey ones too), as typing does. Once the mic has stopped, the
   *  write waits instead: cancelling then would throw away the last pass, which can be everything said. */
  const endDictation = useCallback((write: () => void) => {
    if (voicePhaseRef.current === 'finishing') { afterWords.current.push(write); return; }
    if (voicePhaseRef.current !== 'idle') {
      void voiceCancelRef.current();
      const shown = inputRef.current?.value ?? textRef.current;
      setVoiceTail('');
      setText(shown);
      textRef.current = shown; // the write appends to it in this same tick
    }
    write();
  }, [setText, inputRef, textRef]);

  // Let go of the walkie-talkie, whatever the reason.
  //
  // WHY this is not simply "on key-up": the hold has TWO stages, and both can
  // leak. For the first quarter second nothing is listening yet — only a timer
  // is counting down — and if the user alt-tabs in that window the timer still
  // fires, the microphone opens with the app in the background, and no key-up
  // ever arrives to close it. After that quarter second the microphone IS open,
  // and the same alt-tab would leave it open until the two-second silence stop
  // drops whatever the room said into the message box. So losing the box (or
  // the window, or the whole tab) cancels the countdown AND closes the mic.
  const releaseSpaceHold = useCallback(() => {
    if (spaceHoldTimer.current !== null) { window.clearTimeout(spaceHoldTimer.current); spaceHoldTimer.current = null; }
    if (spaceHeld.current) { spaceHeld.current = false; void voice.stop(); }
  }, [voice.stop]); // eslint-disable-line react-hooks/exhaustive-deps -- voice.stop is the only member read
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') releaseSpaceHold(); };
    window.addEventListener('blur', releaseSpaceHold);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', releaseSpaceHold);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [releaseSpaceHold]);
  /** A Space in the box: true when the walkie-talkie took it, so the box must not type it. */
  /** A Space in the box: true when the walkie-talkie took it, so the box must not type it. */
  const onSpaceKeyDown = (e: React.KeyboardEvent) => {
    // Already talking: the space bar belongs to the microphone.
    if (spaceHeld.current) { e.preventDefault(); return true; }
    // A hold is already counting down, so this is the keyboard
    // repeating itself — swallowed WITHOUT asking the event whether
    // it is a repeat, which is the question that made this a gamble.
    if (spaceHoldTimer.current !== null) { e.preventDefault(); return true; }
    if (voiceCanStart && !recordingRef?.current) {
      // Type nothing yet. Either the hold matures and this was never
      // meant to be a space, or it does not and the space goes in
      // below — in the right place, exactly once.
      e.preventDefault();
      spaceHoldTimer.current = window.setTimeout(() => {
        spaceHoldTimer.current = null;
        spaceHeld.current = true;
        startVoice();
      }, SPACE_HOLD_MS);
      return true;
    }
    return false;
  };
  const onOtherKeyDown = (e: React.KeyboardEvent) => {
    // Any other key while a hold is counting down means the user was
    // typing, not reaching for the microphone. The swallowed space goes
    // in BEFORE this key does.
    if (spaceHoldTimer.current !== null && e.key !== ' ') {
      cancelSpaceHold();
      commitPendingSpace();
    }
  };
  const onSpaceKeyUp = (e: React.KeyboardEvent) => {
    if (e.key !== ' ') return;
    // Let go before the hold matured: that was a space, not a walkie-
    // talkie. This is the only place a held space ever becomes text.
    const wasPending = cancelSpaceHold();
    releaseSpaceHold();
    if (wasPending) commitPendingSpace();
  };
  const holdingSpace = useCallback(() => spaceHeld.current || spaceHoldTimer.current !== null, []);

  return {
    voice, voiceTail, setVoiceTail, voiceBaseRef, startVoice, voiceListening, voiceListeningRef, voiceStopRef, voicePhaseRef, voiceCancelRef,
    releaseSpaceHold, holdingSpace, onSpaceKeyDown, onOtherKeyDown, onSpaceKeyUp, endDictation, dropHeldWrites,
  };
}
