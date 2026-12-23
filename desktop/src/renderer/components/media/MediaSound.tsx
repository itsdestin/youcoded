// A sound in the chat: the file line (name · maker · price, Open, View in folder), then play/pause, the wave
// and the time. One sound plays at a time. Bytes come from media-file.ts as one blob address. The player is
// built on first Play and dropped with the box, so an unplayed sound costs nothing (performance rule 10).
import { memo, useEffect, useRef, useState } from 'react';
import { PanelIconButton } from '../panel-icon-button';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { shortMakerName } from '../../../shared/media-names';
import { useMediaFile } from './media-file';
import { downsamplePeaks, WAVE_BARS } from './media-audio';
import { soundPlaying } from './sound-playing';
import { formatUsd } from './media-copy';
import { useOpenButtons } from './MediaOpenButtons';
import { FileBox, SpeakerGlyph, LoadFailed } from './MediaFileBox';
import { clock } from './MediaVideo';

/** A phone's narrower box: fewer bars so the time does not sit on the wave. */
const NARROW_BARS = 24;

interface Player { isPlaying: boolean; time: number; duration: number | null; failed: boolean; toggle: () => void }
export function useSoundPlayer(src: string, knownDuration: number | undefined): Player {
  const audio = useRef<HTMLAudioElement | null>(null);
  const dispose = useRef<(() => void) | null>(null);
  const me = useRef<{ stop: () => void } | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | null>(knownDuration ?? null);
  const [failed, setFailed] = useState(false);
  // State belongs to the file it was made for, so another sound's first frame is already at 0:00.
  const [forSrc, setForSrc] = useState(src);
  if (forSrc !== src) { setForSrc(src); setIsPlaying(false); setTime(0); setFailed(false); setDuration(knownDuration ?? null); }
  // A player is built from ONE address: a new address drops it.
  useEffect(() => () => {
    // Listeners off BEFORE pause(), whose event would set state during teardown.
    dispose.current?.(); dispose.current = null; audio.current = null;
  }, [src]);
  const build = (): HTMLAudioElement => {
    const a = new Audio(src);
    const on: Array<[string, () => void]> = [
      ['timeupdate', () => setTime((t) => (t === a.currentTime ? t : a.currentTime))],
      ['play', () => { setIsPlaying(true); setFailed(false); }],
      ['pause', () => setIsPlaying(false)],
      ['ended', () => { setIsPlaying(false); setTime(0); a.currentTime = 0; if (soundPlaying.current === me.current) soundPlaying.current = null; }],
      ['loadedmetadata', () => { if (Number.isFinite(a.duration) && a.duration > 0) setDuration((d) => d ?? a.duration); }],
      ['error', () => { setIsPlaying(false); setFailed(true); }],
    ];
    for (const [t, f] of on) a.addEventListener(t, f);
    const mine = { stop: () => a.pause() };
    me.current = mine;
    dispose.current = () => {
      for (const [t, f] of on) a.removeEventListener(t, f);
      a.pause(); if (soundPlaying.current === mine) soundPlaying.current = null;
      a.removeAttribute('src'); a.load();
    };
    return a;
  };
  const toggle = () => {
    const a = (audio.current ??= build());
    if (!a.paused) { a.pause(); return; }
    if (soundPlaying.current && soundPlaying.current !== me.current) soundPlaying.current.stop(); // one sound at a time
    soundPlaying.current = me.current;
    // play() rejects (no device, undecodable file): say so, and stop being "the one playing".
    void a.play().catch(() => { if (soundPlaying.current === me.current) soundPlaying.current = null; setIsPlaying(false); setFailed(true); });
  };
  return { isPlaying, time, duration, failed, toggle };
}

/** "about" only when the price is a guess. */
function metaOf(info: { maker?: string; costUsd?: number; costApproximate?: boolean }): string {
  const price = info.costUsd === undefined ? 'price unknown' : (() => { const t = formatUsd(info.costUsd); return info.costApproximate && !t.startsWith('under') ? `about ${t}` : t; })();
  return [info.maker ? shortMakerName(info.maker) : undefined, price].filter(Boolean).join(' · ');
}

export const SoundResult = memo(function SoundResult({ sessionId, mediaId }: { sessionId: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'loading') {
    // A box of the finished height (rule 12).
    return <div role="status" aria-label="Loading the sound" className="mt-2 h-20 w-full rounded-lg border border-edge bg-well animate-pulse" />;
  }
  if (load.state === 'failed') return <LoadFailed what="sound" onRetry={load.retry} />;
  if (load.state === 'gone') return <FileBox icon={<SpeakerGlyph />} name="This sound isn’t on this computer" />;
  const { info, src, missing, peaks } = load.media;
  if (!src) return <FileBox icon={<SpeakerGlyph />} name={info.name} wrapDetail detail={missing === 'too-large' ? `${metaOf(info)} · too large to play here` : 'Not on this computer'} />;
  return <SoundBox sessionId={sessionId} mediaId={mediaId} src={src} info={info} peaks={peaks} />;
});

function SoundBox({ sessionId, mediaId, src, info, peaks }: { sessionId: string; mediaId: string; src: string; info: { name: string; maker?: string; costUsd?: number; costApproximate?: boolean; durationSec?: number }; peaks?: number[] }) {
  const narrow = useNarrowViewport();
  const open = useOpenButtons(sessionId, mediaId);
  const p = useSoundPlayer(src, info.durationSec);
  const bars = narrow ? NARROW_BARS : WAVE_BARS;
  // An unreadable wave is an even row, not a made-up shape.
  const heights = peaks ? (narrow ? downsamplePeaks(peaks, NARROW_BARS) : peaks) : new Array<number>(bars).fill(0.4);
  const total = p.duration ?? undefined;
  const played = total ? Math.min(bars, Math.round((p.time / total) * bars)) : 0;
  return (
    <div>
      <FileBox icon={<SpeakerGlyph />} name={info.name} detail={metaOf(info)} right={open.buttons}>
        <div className="flex items-center gap-2 px-3 pb-2">
          <PanelIconButton name={p.isPlaying ? 'pause' : 'play'} title={p.isPlaying ? 'Pause' : 'Play'} onClick={p.toggle} />
          {/* Fixed-width bars with stretching gaps: shrinkable bars collapse to hairlines on a phone. */}
          <div aria-hidden className="flex-1 min-w-0 h-5 flex items-center justify-between gap-px">
            {heights.map((h, i) => (
              <span key={i} data-sound-bar="" data-played={i < played ? 'true' : 'false'} style={{ height: `${Math.round(3 + h * 15)}px` }}
                className={`w-1 shrink-0 rounded-full ${i < played ? 'bg-fg-2' : 'bg-fg-faint'}`} />
            ))}
          </div>
          <span className="text-2xs text-fg-muted tabular-nums shrink-0">{total ? `${clock(p.time)} / ${clock(total)}` : clock(p.time)}</span>
        </div>
      </FileBox>
      {open.note}
      {/* Same wording pattern as "Couldn’t open it." */}
      {p.failed && <p role="status" className="mt-1 text-2xs text-fg-muted">Couldn’t play it.</p>}
    </div>
  );
}
