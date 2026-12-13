// The band above the message box while a recording is made (card 267 task 10): the same band voice typing uses, worded "Recording", with Cancel beside Stop;
// after Stop it says it is saving.
import { useEffect } from 'react';
import { StatusStrip } from '../components/ui/StatusStrip';
import { Button } from '../components/ui/Button';
import { VoiceListeningStrip } from '../components/VoiceButton';
import { ScreenMark } from '../shoot-mode';
import type { RecorderPhase } from './useRecorder';

export function RecordingStrip({ rec }: { rec: { phase: RecorderPhase; level: number; seconds: number; micSilent: boolean; stop: () => Promise<void>; cancel: () => void } }) {
  const recording = rec.phase === 'recording';
  // WHY Escape cancels (review 2026-12-13): the band is the only thing on screen that knows a microphone is open, and Escape is how every other open thing is dismissed.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') rec.cancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [recording, rec]);
  return (
    <div className="px-2 sm:px-3 pb-1.5">
      <ScreenMark name="chat/voice/recording" />
      {/* MOCKUP wording: "Recording", "Cancel" and "Saving your recording…" */}
      {rec.phase === 'saving'
        ? <StatusStrip tone="ok">Saving your recording…</StatusStrip>
        : <VoiceListeningStrip label="Recording" level={rec.level} seconds={rec.seconds} micSilent={rec.micSilent} onStop={() => { void rec.stop(); }}
            extraAction={<Button variant="ghost" size="sm" onClick={rec.cancel}>Cancel</Button>} />}
    </div>
  );
}
