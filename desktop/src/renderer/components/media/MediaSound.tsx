// A sound in the chat (card #267 task 8; approved pictures design3-media-sound-card-a-two-lines and, for a phone, design5-media-phone-adjusted).
//
// One bordered box inside the bubble: the file line on top (speaker, name · maker · price, Open and View in folder), then play or pause, the wave that
// fills as it plays, and "0:12 / 0:31". It plays right in the chat, one sound at a time.
//
// WHERE the bytes come from: media:info (name, maker, price, length) then media:read, held as ONE blob address by media-file.ts (never a text address, so a
// few megabytes of audio are not copied into the page as base64). The player is built when Play is first pressed and let go when the box leaves the chat,
// so a sound nobody plays costs nothing (performance rules 2 and 10).
import { memo, useEffect, useRef, useState } from 'react';
import { PanelIconButton } from '../panel-icon-button';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { shortMakerName } from '../../../shared/media-names';
import { useMediaFile } from './media-file';
import { downsamplePeaks, WAVE_BARS } from './media-audio';
import { formatUsd } from './media-copy';
import { useOpenButtons } from './MediaOpenButtons';
import { FileBox, SpeakerGlyph } from './MediaFileBox';
import { clock } from './MediaVideo';

/** A phone's box is narrower: half the bars (approved design5: "the wave has fewer bars so the time no longer sits on top of it"). */
const NARROW_BARS = 32;

// Only one sound plays at a time: starting one stops the one that was playing.
let playing: { stop: () => void } | null = null;

interface Player { isPlaying: boolean; time: number; duration: number | null; failed: boolean; toggle: () => void }
function useSoundPlayer(src: string, knownDuration: number | undefined): Player {
  const audio = useRef<HTMLAudioElement | null>(null);
  const me = useRef<{ stop: () => void } | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | null>(knownDuration ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => {
    // WHY on unmount: a sound must not keep playing from a chat that scrolled away or closed; the blob is let go with it.
    const a = audio.current; if (!a) return;
    a.pause(); if (playing === me.current) playing = null;
    a.removeAttribute('src'); a.load(); audio.current = null;
  }, []);
  const build = (): HTMLAudioElement => {
    const a = new Audio(src);
    a.addEventListener('timeupdate', () => setTime((t) => (t === a.currentTime ? t : a.currentTime)));
    a.addEventListener('play', () => { setIsPlaying(true); setFailed(false); });
    a.addEventListener('pause', () => setIsPlaying(false));
    a.addEventListener('ended', () => { setIsPlaying(false); setTime(0); a.currentTime = 0; if (playing === me.current) playing = null; });
    a.addEventListener('loadedmetadata', () => { if (Number.isFinite(a.duration) && a.duration > 0) setDuration((d) => d ?? a.duration); });
    a.addEventListener('error', () => { setIsPlaying(false); setFailed(true); });
    me.current = { stop: () => a.pause() };
    return a;
  };
  const toggle = () => {
    const a = (audio.current ??= build());
    if (!a.paused) { a.pause(); return; }
    if (playing && playing !== me.current) playing.stop();
    playing = me.current;
    // WHY the catch: play() rejects when the browser refuses (no sound device, a file it cannot decode); the box then says so instead of sitting on Pause.
    void a.play().catch(() => { setIsPlaying(false); setFailed(true); });
  };
  return { isPlaying, time, duration, failed, toggle };
}

/** Name over maker · price. "about" only when the price rests on a guess; a price under a cent says so in words (never "$0.00"). */
function metaOf(info: { maker?: string; costUsd?: number; costApproximate?: boolean }): string {
  const price = info.costUsd === undefined ? 'price unknown' : (() => { const t = formatUsd(info.costUsd); return info.costApproximate && !t.startsWith('under') ? `about ${t}` : t; })();
  return [info.maker ? shortMakerName(info.maker) : undefined, price].filter(Boolean).join(' · ');
}

export const SoundResult = memo(function SoundResult({ sessionId, mediaId }: { sessionId: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'loading') {
    // WHY a box of about the finished height: the chat must not jump when the sound arrives (rule 12).
    return <div role="status" aria-label="Loading the sound" className="mt-2 h-20 w-full rounded-lg border border-edge bg-well animate-pulse" />;
  }
  if (load.state === 'gone') return <FileBox icon={<SpeakerGlyph />} name="This sound isn’t on this computer" />;
  const { info, src, missing, peaks } = load.media;
  if (!src) return <FileBox icon={<SpeakerGlyph />} name={info.name} detail={missing === 'too-large' ? `${metaOf(info)} · too large to play here` : 'Not on this computer'} />;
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
          {/* WHY each bar has a starting width (basis-0.5) and not 0: a bubble is as wide as its contents, so bars with no width of their own made the wave vanish on a phone. */}
          <div aria-hidden className="flex-1 min-w-0 h-5 flex items-center gap-0.5">
            {heights.map((h, i) => (
              <span key={i} data-sound-bar="" data-played={i < played ? 'true' : 'false'} style={{ height: `${Math.round(3 + h * 15)}px` }}
                className={`basis-0.5 grow shrink min-w-px max-w-1 rounded-full ${i < played ? 'bg-fg-2' : 'bg-fg-faint'}`} />
            ))}
          </div>
          <span className="text-2xs text-fg-muted tabular-nums shrink-0">{total ? `${clock(p.time)} / ${clock(total)}` : clock(p.time)}</span>
        </div>
      </FileBox>
      {open.note}
      {/* MOCKUP wording: "Couldn’t play it." (same pattern as "Couldn’t open it.") */}
      {p.failed && <p role="status" className="mt-1 text-2xs text-fg-muted">Couldn’t play it.</p>}
    </div>
  );
}
