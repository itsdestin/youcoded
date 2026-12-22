// A recording you sent, inside your own message (card 267 task 10; approved picture design-media-sound-card-sent: play or pause, the wave that fills as it
// plays, "0:07 / 0:18" — and nothing else, because it is your own voice and not something the assistant made).
//
// It draws in the bubble's own colours (the bubble is the card), and plays through the same player as the assistant's sounds (MediaSound.useSoundPlayer), so only
// one sound plays at a time across both. No AI-made label, no cost, no Open buttons: those belong to files the assistant makes.
// WHERE the sound comes from: the bytes this window just recorded (recording/recent.ts) if it has them, else the file, read through artifacts:read-binary
// (a project folder the app already shows). When neither works the box says so instead of showing a Play that does nothing.
import { memo, useEffect, useState } from 'react';
import { PanelIcon } from '../panel-icon-button';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { recentRecording } from '../../recording/recent';
import { wavSeconds } from '../../recording/wav';
import { wavPeaks, downsamplePeaks } from './media-audio';
import { useSoundPlayer } from './MediaSound';
import { clock } from './MediaVideo';

// WHY fewer bars than the assistant's sound box: there is no file line above, so the whole box is one row (play, wave, time) inside a bubble about 20rem (15rem on a phone) wide,
// and a monospaced theme's time is wide. 28 and 18 bars always leave the time clear of the wave (checked in meadow-mist and halftone-dimension).
const BARS = 28;
const NARROW_BARS = 18;
type Loaded = { state: 'loading' } | { state: 'gone' } | { state: 'ready'; src: string; peaks?: number[]; seconds?: number };
type Read = { ok: boolean; bytes?: Uint8Array; base64?: string };

function useRecordingSource(path: string): Loaded {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  useEffect(() => {
    let live = true; let url: string | undefined;
    const show = (bytes: Uint8Array) => {
      url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'audio/wav' }));
      if (live) setLoaded({ state: 'ready', src: url, peaks: wavPeaks(bytes) ?? undefined, seconds: wavSeconds(bytes) || undefined }); else URL.revokeObjectURL(url);
    };
    const have = recentRecording(path);
    if (have) { show(have); return () => { live = false; if (url) URL.revokeObjectURL(url); }; }
    setLoaded({ state: 'loading' });
    const read = (window as any).claude?.artifacts?.readBinary as ((p: string, o: { raw: true }) => Promise<Read>) | undefined;
    // WHY raw: a ten-minute recording is 19 MB; as text it held the engine and then this page. Text only comes back from an older computer's bridge.
    void (read ? read(path, { raw: true }) : Promise.resolve<Read>({ ok: false })).catch((): Read => ({ ok: false })).then((r) => {
      if (!live) return;
      if (r.ok && r.bytes instanceof Uint8Array) { show(r.bytes); return; }
      if (!r.ok || !r.base64) { setLoaded({ state: 'gone' }); return; }
      show(Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0)));
    });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [path]);
  return loaded;
}

export const RecordingBubbleBox = memo(function RecordingBubbleBox({ path }: { path: string }) {
  const load = useRecordingSource(path);
  if (load.state === 'loading') {
    // WHY a box of the finished height: the chat must not jump when the sound arrives (rule 12).
    return <span role="status" aria-label="Loading your recording" className="block h-7 w-56 max-w-full rounded-full bg-on-accent/10 animate-pulse" />;
  }
  // MOCKUP wording: "Recording not on this computer" (the same plain sentence the assistant's sound box uses for a file made elsewhere).
  if (load.state === 'gone') return <span className="text-xs text-on-accent/70">Recording not on this computer</span>;
  return <RecordingPlayer src={load.src} peaks={load.peaks} seconds={load.seconds} />;
});

function RecordingPlayer({ src, peaks, seconds }: { src: string; peaks?: number[]; seconds?: number }) {
  const narrow = useNarrowViewport();
  const p = useSoundPlayer(src, seconds);
  const bars = narrow ? NARROW_BARS : BARS;
  const heights = peaks ? downsamplePeaks(peaks, bars) : new Array<number>(bars).fill(0.4);
  const total = p.duration ?? undefined;
  const played = total ? Math.min(bars, Math.round((p.time / total) * bars)) : 0;
  // WHY a set width: the bubble is only as wide as its contents, and bars that may not shrink would otherwise run under the time (phone shot). 15rem on a phone, 20rem beside it.
  return (
    <span className="flex items-center gap-2 min-w-0 w-60 sm:w-80 max-w-full" data-recording-box="">
      <button type="button" aria-label={p.isPlaying ? 'Pause' : 'Play'} onClick={p.toggle}
        className="w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0 hover:bg-on-accent/10 transition-colors">
        <PanelIcon name={p.isPlaying ? 'pause' : 'play'} />
      </button>
      {/* WHY fixed-width bars with the room between them stretching: the same rule as the assistant's sound box (bars that could shrink collapsed to hairlines on a phone). */}
      <span aria-hidden className="flex-1 min-w-0 h-5 flex items-center justify-between gap-px">
        {heights.map((h, i) => (
          <span key={i} data-sound-bar="" data-played={i < played ? 'true' : 'false'} style={{ height: `${Math.round(3 + h * 15)}px` }}
            className={`w-1 shrink-0 rounded-full ${i < played ? 'bg-on-accent' : 'bg-on-accent/35'}`} />
        ))}
      </span>
      <span className="text-2xs text-on-accent/70 tabular-nums shrink-0">{total ? `${clock(p.time)} / ${clock(total)}` : clock(p.time)}</span>
      {p.failed && <span role="status" className="text-2xs text-on-accent/70 shrink-0">Couldn’t play it.</span>}
    </span>
  );
}
