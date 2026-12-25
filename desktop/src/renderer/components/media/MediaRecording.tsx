// A recording you sent, inside your own message: play/pause, the wave that fills, the time, nothing else.
// Drawn in the bubble's colours and played through MediaSound.useSoundPlayer, so one sound plays at a time.
// Bytes come from recording/recent.ts if this window recorded it, else artifacts:read-binary; when neither
// works the box says so instead of showing a dead Play.
import { memo, useEffect, useState } from 'react';
import { PanelIcon } from '../panel-icon-button';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { recentRecording } from '../../recording/recent';
import { wavSeconds } from '../../recording/wav';
import { wavPeaks, downsamplePeaks } from './media-audio';
import { useSoundPlayer } from './MediaSound';
import { clock } from './MediaVideo';

// Fewer bars than the assistant's box: one row inside a bubble about 20rem (15rem phone) wide, and a
// monospaced theme's time is wide.
const BARS = 28;
const NARROW_BARS = 18;
type Loaded = { state: 'loading' } | { state: 'gone' } | { state: 'failed' } | { state: 'ready'; src: string; peaks?: number[]; seconds?: number };
type Read = { ok: boolean; bytes?: Uint8Array; base64?: string };

function useRecordingSource(path: string): Loaded & { retry: () => void } {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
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
    // raw: a long recording as text stalls the engine and page. Text only comes from an older computer's bridge.
    void (read ? read(path, { raw: true }) : Promise.resolve<Read>({ ok: false })).catch(() => null).then((r) => { // benign: a null answer is drawn as "couldn't be loaded" with Try again
      if (!live) return;
      if (!r) { setLoaded({ state: 'failed' }); return; }
      if (r.ok && r.bytes instanceof Uint8Array) { show(r.bytes); return; }
      if (!r.ok || !r.base64) { setLoaded({ state: 'gone' }); return; }
      show(Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0)));
    });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [path, attempt]);
  return { ...loaded, retry: () => setAttempt((n) => n + 1) };
}

export const RecordingBubbleBox = memo(function RecordingBubbleBox({ path }: { path: string }) {
  const load = useRecordingSource(path);
  if (load.state === 'loading') {
    // A box of the finished height, so the chat does not jump (rule 12).
    return <span role="status" aria-label="Loading your recording" className="block h-7 w-56 max-w-full rounded-full bg-on-accent/10 animate-pulse" />;
  }
  if (load.state === 'failed') {
    return (
      <span className="flex items-center gap-2 text-xs text-on-accent/70">Recording couldn’t be loaded
        <button type="button" className="underline text-on-accent" onClick={load.retry}>Try again</button>
      </span>
    );
  }
  // The same plain sentence the sound box uses for a file made elsewhere.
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
  // A set width: the bubble is as wide as its contents, and unshrinkable bars would run under the time.
  return (
    <span className="flex items-center gap-2 min-w-0 w-60 sm:w-80 max-w-full" data-recording-box="">
      <button type="button" aria-label={p.isPlaying ? 'Pause' : 'Play'} onClick={p.toggle}
        className="w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0 hover:bg-on-accent/10 transition-colors">
        <PanelIcon name={p.isPlaying ? 'pause' : 'play'} />
      </button>
      {/* Fixed-width bars with stretching gaps: shrinkable bars collapse to hairlines on a phone. */}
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
