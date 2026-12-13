// A video in the chat (card #267 task 7, design §8; approved picture design4-media-video-card-making-then-small).
//
// While it is made: ONE box line, "Making your video · About 2 minutes left. You can keep chatting.", with Stop at the right and the progress bar under it.
// Finished: the SMALL card, the first frame at the left, name over "0:08 · maker · $0.80" beside it, and the same two icon buttons as pictures (Open, View in folder)
// at the right. It never plays in the chat; Open hands it to the computer's video player.
// Not finished: a notice in the design's own style, then the "may have been charged" line with Clear when money may have moved (maybe-charged row).
//
// WHERE the state comes from: the host's `media-jobs` fact (media-jobs-store.ts) while a job is live, `media:info` after (it is what survives a restart). A card
// subscribes to ITS job only, so a progress update redraws this card and nothing else (performance rule 3).
import { memo, useState } from 'react';
import type { MediaJobFact, MediaJobReason, MediaJobState } from '../../../shared/media-types';
import { PanelIconButton } from '../panel-icon-button';
import { Button, Callout } from '../ui';
import { ProgressBar } from '../ui/ProgressBar';
import { ErrorState } from '../ui/states';
import { BugReportPopup } from '../development/BugReportPopup';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { useMediaJob } from '../../state/media-jobs-store';
import { useMediaFile } from './media-file';
import { SERVICE_NAMES } from './media-result';
import { formatUsd } from './media-copy';
import { shortMakerName } from '../../../shared/media-names';
import { canOpenMedia, canRevealMedia, openMedia, revealMedia, stopVideo } from './media-actions';
import { MaybeChargedLine } from './MaybeChargedLine';

const G = ({ children, size = 14 }: { children: React.ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
// Drawn in the app's own icon style because Icons.tsx has no video mark (same glyph as the approved mockup).
const VideoGlyph = ({ size }: { size?: number }) => <G size={size}><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" /><rect x="2" y="6" width="14" height="12" rx="2" /></G>;

const BOX = 'mt-2 w-145 max-w-full rounded-lg border border-edge bg-well overflow-hidden';

/** m:ss, as the approved card shows it ("0:08"). */
export function clock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The time left in words. null = say nothing about time (the service has not said how far along it is). MOCKUP wording, except "About N minutes left", which the picture shows. */
export function timeLeft(etaSec: number | undefined): string | null {
  if (etaSec === undefined) return null;
  if (etaSec < 45) return 'Less than a minute left';
  if (etaSec < 90) return 'About a minute left';
  return `About ${Math.round(etaSec / 60)} minutes left`;
}

function Making({ sessionId, mediaId, job }: { sessionId: string; mediaId: string; job?: MediaJobFact }) {
  const narrow = useNarrowViewport();
  const [stopping, setStopping] = useState(false);
  const left = timeLeft(job?.etaSec);
  const detail = `${left ? `${left}. ` : ''}You can keep chatting.`;
  return (
    <div className={BOX} role="status" aria-label="Making your video">
      <div className="flex items-center gap-2 px-3 py-1.5 select-none">
        <span className="shrink-0 inline-flex text-fg-dim"><VideoGlyph /></span>
        <span aria-hidden className="w-px h-3.5 bg-edge shrink-0" />
        {narrow ? (
          <span className="flex-1 min-w-0 flex flex-col">
            <span className="text-xs font-medium text-fg-2 truncate">Making your video</span>
            {/* WHY wraps, not truncated: on a phone the time left is the useful part of this line */}
            <span className="text-2xs text-fg-muted">{detail}</span>
          </span>
        ) : (
          <>
            <span className="text-xs font-medium text-fg-2 shrink-0">Making your video</span>
            <span className="text-xs text-fg-muted truncate flex-1 min-w-0">· {detail}</span>
          </>
        )}
        {/* Stop is on every screen that can see the job: it only stops the app watching, so a phone may press it too. */}
        <Button variant="secondary" size="sm" disabled={stopping} onClick={() => { setStopping(true); void stopVideo(sessionId, mediaId).then((ok) => { if (!ok) setStopping(false); }); }}>Stop</Button>
      </div>
      {/* WHY no bar until the service gives a progress: a bar that sits at 0 or wanders is a made-up promise. */}
      {job?.progress !== undefined && <div className="px-3 pb-2"><ProgressBar percent={job.progress * 100} aria-label="Video progress" /></div>}
    </div>
  );
}

interface Ended { state: Exclude<MediaJobState, 'making' | 'done'>; reason?: MediaJobReason; detail?: string; chargeId?: string; service?: string }

const FAILED_SAYS: Partial<Record<MediaJobReason, string>> = {
  failed: 'The service said it could not finish the video.',
  cancelled: 'The service stopped making the video.',
  expired: 'The service did not finish the video in time and dropped it.',
};
// MOCKUP wording for the endings with no verdict from the service.
const NO_VERDICT: Partial<Record<MediaJobReason, string>> = {
  stopped: 'You stopped this video.',
  'timed-out': 'The video did not arrive after a long wait.',
  lost: 'The service stopped answering about this video.',
};

function Finished({ sessionId, mediaId }: { sessionId: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  const narrow = useNarrowViewport();
  if (load.state === 'loading') return <div role="status" aria-label="Loading the video" className={`${BOX} h-20 animate-pulse`} />;
  if (load.state === 'gone') return <div className={`${BOX} px-3 py-2 text-xs text-fg-muted`}>This video isn’t on this computer</div>;
  const { info, src } = load.media;
  if (info.jobState === 'making') return <Making sessionId={sessionId} mediaId={mediaId} />;
  if (info.jobState === 'failed' || info.jobState === 'unconfirmed') {
    return <EndedNotice sessionId={sessionId} e={{ state: info.jobState, reason: info.jobReason, detail: info.jobDetail, chargeId: info.chargeId, service: info.service ? SERVICE_NAMES[info.service] : undefined }} />;
  }
  // WHY no company word, as on pictures: "<maker> · <price>"; the length leads, as approved ("0:08 · Veo 4 · $0.80").
  const meta = [info.durationSec !== undefined ? clock(info.durationSec) : undefined, info.maker ? shortMakerName(info.maker) : undefined,
    info.costUsd === undefined ? 'price unknown' : formatUsd(info.costUsd)].filter(Boolean).join(' · ');
  if (!load.media.src && load.media.missing !== 'too-large') return <div className={`${BOX} px-3 py-2 text-xs text-fg-muted`}>This video isn’t on this computer</div>;
  return (
    <div className={BOX}>
      <div className="flex items-center gap-3 p-2">
        {/* The first frame. WHY a paused <video> on a blob: it shows frame one with no extra file, and never plays here (it opens in the video player). Fixed size, so nothing moves when it loads. */}
        <div className={`${narrow ? 'w-20 h-12' : 'w-28 h-16'} shrink-0 rounded-md overflow-hidden bg-inset flex items-center justify-center text-fg-dim`}>
          {src ? <video src={`${src}#t=0.1`} preload="metadata" muted playsInline tabIndex={-1} aria-label={info.name} className="w-full h-full object-cover pointer-events-none" /> : <VideoGlyph size={20} />}
        </div>
        <div className="flex-1 min-w-0 flex flex-col">
          <span className="text-xs font-medium text-fg-2 truncate">{info.name}</span>
          <span className="text-xs text-fg-muted truncate">{load.media.missing === 'too-large' ? `${meta} · too large to show here` : meta}</span>
        </div>
        <span className="flex items-center gap-1 shrink-0">
          {canOpenMedia() && <PanelIconButton name="external" title="Open" onClick={() => { void openMedia(sessionId, mediaId); }} />}
          {canRevealMedia() && <PanelIconButton name="folder" title="View in folder" onClick={() => { void revealMedia(sessionId, mediaId); }} />}
        </span>
      </div>
    </div>
  );
}
function EndedNotice({ sessionId, e }: { sessionId: string; e: Ended }) {
  const [report, setReport] = useState(false);
  const maybe = e.chargeId ? { service: e.service, chargeId: e.chargeId } : undefined;
  return (
    <div className="mt-2 space-y-1">
      {e.reason === 'download' ? (
        <Callout tone="warning" role="status">The video was made and paid for, but it could not be saved on this computer.</Callout>
      ) : e.state === 'failed' ? (
        <ErrorState title="Making the video didn’t work" explainer={FAILED_SAYS[e.reason ?? 'failed'] ?? FAILED_SAYS.failed!} details={e.detail} onReportBug={() => setReport(true)} />
      ) : (
        <Callout tone="warning" role="status">{NO_VERDICT[e.reason ?? 'lost'] ?? NO_VERDICT.lost}</Callout>
      )}
      {maybe && <MaybeChargedLine sessionId={sessionId} mc={maybe} />}
      {report && <BugReportPopup open onClose={() => setReport(false)} context={{ surface: 'Making a video', error: e.detail ?? e.reason ?? 'failed' }} />}
    </div>
  );
}

/** One video job's card, from the media id in the tool result's outcome line. */
export const VideoResult = memo(function VideoResult({ sessionId, mediaId }: { sessionId: string; mediaId: string }) {
  const job = useMediaJob(sessionId, mediaId);
  if (job?.state === 'making') return <Making sessionId={sessionId} mediaId={mediaId} job={job} />;
  if (job && (job.state === 'failed' || job.state === 'unconfirmed')) {
    return <EndedNotice sessionId={sessionId} e={{ state: job.state, reason: job.reason, detail: job.detail, chargeId: job.chargeId, service: job.service ? SERVICE_NAMES[job.service] : undefined }} />;
  }
  // done, or nothing said by the host (a chat opened after a restart): the file index is the truth.
  return <Finished sessionId={sessionId} mediaId={mediaId} />;
});
