// What a finished media call looks like in the chat, inside the assistant bubble after the tool cards
// (AssistantTurnBubble pulls these calls out of their tool group). A picture reserves its height from the
// stored size (performance rule 12); a file not on this computer says so; a failure is a notice (unknown
// cause: <ErrorState>); a request that may have been charged gets one line with Clear.
import { memo, useMemo, useState } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { ChatImage } from '../MarkdownContent';
import { Button, Callout } from '../ui';
import { ErrorState } from '../ui/states';
import { BugReportPopup } from '../development/BugReportPopup';
import { useMediaFile } from './media-file';
import { mediaOutcome, type MediaFailure } from './media-result';
import { formatUsd } from './media-copy';
import { shortMakerName } from '../../../shared/media-names';
import { useOpenButtons } from './MediaOpenButtons';
import { MaybeChargedLine } from './MaybeChargedLine';
import { VideoResult } from './MediaVideo';
import { SoundResult } from './MediaSound';
import { FileBox, LoadFailed } from './MediaFileBox';

/** A height cap (32rem) written as a width limit: min(column, 32rem * aspect). The loading stand-in uses the
 *  same style, so nothing moves. */
const MAX_PICTURE_REM = 32;
const pictureShape = (width: number, height: number): React.CSSProperties =>
  ({ aspectRatio: `${width} / ${height}`, width: `min(100%, ${((MAX_PICTURE_REM * width) / height).toFixed(3)}rem)` });

function PictureResult({ sessionId, mediaId }: { sessionId: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'loading') {
    // The stand-in takes the picture's shape as soon as media:info has said it (rule 12).
    return load.size
      ? <div role="status" aria-label="Loading the picture" style={pictureShape(load.size.width, load.size.height)} className="my-2 rounded-lg bg-well animate-pulse" />
      : <div role="status" aria-label="Loading the picture" className="my-2 h-40 w-full rounded-lg bg-well animate-pulse" />;
  }
  if (load.state === 'failed') return <LoadFailed what="picture" onRetry={load.retry} />;
  if (load.state === 'gone') return <FileBox name="This picture isn’t on this computer" />;
  const { info, src, missing } = load.media;
  // No company word: the money card names the service.
  const meta = [info.maker ? shortMakerName(info.maker) : undefined, info.costUsd === undefined ? 'price unknown' : formatUsd(info.costUsd)].filter(Boolean).join(' · ');
  const ratio = info.width && info.height ? pictureShape(info.width, info.height) : undefined;
  if (!src) {
    return (
      <div>
        <FileBox name={info.name} detail={missing === 'too-large' ? `${meta} · too large to show here` : 'Not on this computer'} />
      </div>
    );
  }
  return <FinishedPicture sessionId={sessionId} mediaId={mediaId} src={src} info={info} meta={meta} ratio={ratio} />;
}

function FinishedPicture({ sessionId, mediaId, src, info, meta, ratio }: { sessionId: string; mediaId: string; src: string; info: { name: string }; meta: string; ratio?: React.CSSProperties }) {
  const open = useOpenButtons(sessionId, mediaId);
  return (
    <div>
      {/* aspect-ratio on the img: right height from the first paint. */}
      <ChatImage src={src} alt={info.name} style={ratio} className={ratio ? 'block max-w-full rounded-lg my-2 object-contain' : 'block w-full rounded-lg my-2 object-contain'}
        data-media-id={mediaId} data-media-session={sessionId} data-media-name={info.name} />
      <FileBox name={info.name} detail={meta} right={open.buttons} />
      {open.note}
    </div>
  );
}

const openPage = (url: string) => { void (window as any).claude.shell.openExternal(url); };

function FailureNotice({ failure, what, onReport }: { failure: MediaFailure; what: 'picture' | 'sound' | 'video'; onReport: () => void }) {
  // "Nothing was charged." only when the outcome line said no money moved, so it never contradicts "may have been charged".
  const none = failure.nothingCharged ? ' Nothing was charged.' : '';
  switch (failure.kind) {
    case 'refused':
      // Says it refused.
      return <Callout tone="warning" role="status">The service refused this request.{none}</Callout>;
    case 'busy':
      // A busy service is not an empty account.
      return <Callout tone="warning" role="status">{failure.said || 'The service is busy right now.'}{none} Try again shortly.</Callout>;
    case 'out-of-credit':
      return (
        <Callout tone="danger" role="alert" actions={failure.billingUrl
          ? <Button variant="primary" size="sm" onClick={() => openPage(failure.billingUrl!)}>Open billing page</Button>
          : undefined}>
          {failure.said || 'The account is out of credit.'}{none}
        </Callout>
      );
    case 'not-set-up':
      // The button goes to the service's verification page when we have one, else Cloud providers.
      return (
        <Callout tone="danger" role="alert" actions={failure.verifyUrl
          ? <Button variant="primary" size="sm" onClick={() => openPage(failure.verifyUrl!)}>Open verification page</Button>
          : <Button variant="primary" size="sm" onClick={() => window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'))}>Open Cloud providers</Button>}>
          {failure.said || 'This account isn’t set up for that maker yet.'}{none}
        </Callout>
      );
    default:
      // Unknown cause (docs/error-message-standards.md). The service's words go under Details.
      return <ErrorState title={`Making the ${what} didn’t work`} explainer={`Something went wrong while making it, and the cause isn’t known.${none}`} details={failure.detail} onReportBug={onReport} />;
  }
}

const OneResult = memo(function OneResult({ tool, sessionId }: { tool: ToolCallState; sessionId: string }) {
  const outcome = useMemo(() => mediaOutcome(tool), [tool.toolUseId, tool.toolName, tool.status, tool.response, tool.error]); // eslint-disable-line react-hooks/exhaustive-deps -- only these fields are read
  const [report, setReport] = useState(false);
  if (!outcome) return null;
  if (outcome.kind === 'picture') return <PictureResult sessionId={sessionId} mediaId={outcome.mediaId} />;
  if (outcome.kind === 'sound') return <SoundResult sessionId={sessionId} mediaId={outcome.mediaId} />;
  if (outcome.kind === 'video') return <VideoResult sessionId={sessionId} mediaId={outcome.mediaId} />;
  return (
    <div className="mt-2 space-y-1">
      {outcome.unsaved && <Callout tone="warning" role="status">The {outcome.what ?? 'picture'} was made and paid for, but it could not be saved on this computer.</Callout>}
      {outcome.failure && <FailureNotice failure={outcome.failure} what={outcome.what ?? 'picture'} onReport={() => setReport(true)} />}
      {outcome.maybeCharged && <MaybeChargedLine sessionId={sessionId} mc={outcome.maybeCharged} />}
      {report && outcome.failure && <BugReportPopup open onClose={() => setReport(false)} context={{ surface: outcome.what === 'video' ? 'Making a video' : outcome.what === 'sound' ? 'Making a sound' : 'Making a picture', error: outcome.failure.detail }} />}
    </div>
  );
});

/** Every finished media call of a bubble, in order. */
export function MediaResults({ tools, sessionId }: { tools: ToolCallState[]; sessionId: string }) {
  return <>{tools.map((t) => <OneResult key={t.toolUseId} tool={t} sessionId={sessionId} />)}</>;
}

/** Does this call draw as a media result (so the bubble pulls it out of its tool group)? */
// A plain boolean, not a type guard: a guard narrows to `never` on false, breaking AssistantTurnBubble's later checks.
export function drawsAsMediaResult(tool: ToolCallState | undefined): boolean {
  return !!tool && mediaOutcome(tool) !== null;
}
