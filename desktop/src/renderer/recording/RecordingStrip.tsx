// The band above the message box while a recording is made: the same band voice typing uses, worded "Recording",
// with Cancel beside Stop; after Stop it says it is saving.
import { useEffect } from 'react';
import { StatusStrip } from '../components/ui/StatusStrip';
import { Button } from '../components/ui/Button';
import { ErrorState } from '../components/ui/states';
import { VoiceListeningStrip } from '../components/VoiceButton';
import { ScreenMark } from '../shoot-mode';
import type { RecorderPhase } from './useRecorder';

export function RecordingStrip({ rec }: { rec: { phase: RecorderPhase; level: number; seconds: number; micSilent: boolean; stop: () => Promise<void>; cancel: () => void; unsaved?: { error: string } | null; retry?: () => Promise<void>; discard?: () => void } }) {
  const recording = rec.phase === 'recording';
  // Escape cancels: the band is the only thing showing a microphone is open, and Escape dismisses everything else.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') rec.cancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [recording, rec]);
  if (rec.phase === 'idle') {
    if (!rec.unsaved) return null;
    const full = /ENOSPC/.test(rec.unsaved.error);
    return (
      <div className="px-2 sm:px-3 pb-1.5">
        <ErrorState variant="inline" message={full ? 'The recording could not be saved: there is not enough space.' : 'The recording could not be saved.'}
          details={full ? undefined : rec.unsaved.error} onRetry={() => { void rec.retry?.(); }}
          moreActions={[{ label: 'Discard', onClick: () => rec.discard?.() }]} />
      </div>
    );
  }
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
