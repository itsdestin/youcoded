// The band above the message box while a recording is made (card 267 task 10): the same band voice typing uses, worded "Recording"; after Stop it says it is saving.
import { StatusStrip } from '../components/ui/StatusStrip';
import { VoiceListeningStrip } from '../components/VoiceButton';
import { ScreenMark } from '../shoot-mode';
import type { RecorderPhase } from './useRecorder';

export function RecordingStrip({ rec }: { rec: { phase: RecorderPhase; level: number; seconds: number; micSilent: boolean; stop: () => Promise<void> } }) {
  return (
    <div className="px-2 sm:px-3 pb-1.5">
      <ScreenMark name="chat/voice/recording" />
      {/* MOCKUP wording: "Recording" and "Saving your recording…" */}
      {rec.phase === 'saving'
        ? <StatusStrip tone="ok">Saving your recording…</StatusStrip>
        : <VoiceListeningStrip label="Recording" level={rec.level} seconds={rec.seconds} micSilent={rec.micSilent} onStop={() => { void rec.stop(); }} />}
    </div>
  );
}
