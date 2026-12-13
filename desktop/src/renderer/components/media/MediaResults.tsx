// What a finished media call looks like in the chat (card #267, design §8; approved pictures design2-media-picture-result-row and menu,
// design3-media-approval-b-header-* for the notices). Drawn INSIDE the assistant bubble after the tool cards, the way the deliverables card is
// (AssistantTurnBubble pulls these calls out of their tool group).
//
// Picture: full width with its height reserved from the stored width/height (performance rule 12: nothing jumps when the bytes arrive), then the
// bordered file box (icon | name · maker · cost | Open, View in folder). A file that is not on this computer is a box that says so, never a broken picture.
// Failure: the design's notice in place of a result; an unknown cause is the general <ErrorState> with Report bug (error-message-standards).
// A request that may have been charged: one line under it, with Clear.
import { memo, useCallback, useMemo, useState } from 'react';
import type { ToolCallState } from '../../../shared/types';
import { ChatImage } from '../MarkdownContent';
import { PanelIconButton } from '../panel-icon-button';
import { Button, Callout } from '../ui';
import { ErrorState } from '../ui/states';
import { BugReportPopup } from '../development/BugReportPopup';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { useMediaFile } from './media-file';
import { mediaOutcome, type MediaFailure, type MaybeCharged } from './media-result';
import { formatUsd } from './media-copy';
import { canClearUnconfirmed, canOpenMedia, canRevealMedia, clearUnconfirmedCharge, openMedia, revealMedia } from './media-actions';

const G = ({ children, size = 14 }: { children: React.ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
// Drawn in the app's own icon style because Icons.tsx has no picture mark (same glyph as the approved mockup).
const ImageGlyph = () => <G><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" /></G>;

/** The in-bubble container (DeliverablesCard's frame): icon | divider | name | detail ... actions. */
function FileBox({ name, detail, right }: { name: string; detail?: string; right?: React.ReactNode }) {
  // WHY two stacked lines on a phone (approved design5-media-phone-adjusted): name over "maker · cost", so neither is cut to "Goog…".
  const narrow = useNarrowViewport();
  return (
    <div className="mt-2 rounded-lg border border-edge bg-well overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-1.5 select-none">
        <span className="shrink-0 inline-flex text-fg-dim"><ImageGlyph /></span>
        <span aria-hidden className="w-px h-3.5 bg-edge shrink-0" />
        {narrow ? (
          <span className="flex-1 min-w-0 flex flex-col">
            <span className="text-xs font-medium text-fg-2 truncate">{name}</span>
            {detail && <span className="text-2xs text-fg-muted truncate">{detail}</span>}
          </span>
        ) : (
          <>
            <span className="text-xs font-medium text-fg-2 shrink-0 max-w-48 truncate">{name}</span>
            {detail ? <span className="text-xs text-fg-muted truncate flex-1 min-w-0">· {detail}</span> : <span className="flex-1" />}
          </>
        )}
        {right && <span className="flex items-center gap-1 shrink-0">{right}</span>}
      </div>
    </div>
  );
}

function PictureResult({ sessionId, mediaId }: { sessionId: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'loading') {
    // WHY a fixed-height stand-in: the chat must not jump when the picture arrives (rule 12). The real height comes from info as soon as it is known.
    return <div role="status" aria-label="Loading the picture" className="my-2 h-40 w-full rounded-lg bg-well animate-pulse" />;
  }
  if (load.state === 'gone') return <FileBox name="This picture isn’t on this computer" />;
  const { info, src, missing } = load.media;
  const meta = [info.maker, info.costUsd === undefined ? 'price unknown' : formatUsd(info.costUsd)].filter(Boolean).join(' · ');
  const ratio = info.width && info.height ? { aspectRatio: `${info.width} / ${info.height}` } : undefined;
  if (!src) {
    return (
      <div>
        <FileBox name={info.name} detail={missing === 'too-large' ? `${meta} · too large to show here` : 'Not on this computer'} />
      </div>
    );
  }
  return (
    <div>
      {/* WHY aspect-ratio on the picture itself: the box is the right height from the first paint, before the bytes are decoded. */}
      <ChatImage src={src} alt={info.name} style={ratio} className="block w-full rounded-lg my-2 object-contain"
        data-media-id={mediaId} data-media-session={sessionId} data-media-name={info.name} />
      <FileBox name={info.name} detail={meta} right={<>
        {canOpenMedia() && <PanelIconButton name="external" title="Open" onClick={() => { void openMedia(sessionId, mediaId); }} />}
        {canRevealMedia() && <PanelIconButton name="folder" title="View in folder" onClick={() => { void revealMedia(sessionId, mediaId); }} />}
      </>} />
    </div>
  );
}

function FailureNotice({ failure, onReport }: { failure: MediaFailure; onReport: () => void }) {
  switch (failure.kind) {
    case 'refused':
      // FIXED-BY-DECK (F-refused): says it refused, nothing is charged. Wording is the mockup's.
      return <Callout tone="warning" role="status">The service refused this request. Nothing was charged.</Callout>;
    case 'busy':
      // FIXED-BY-DECK (busy): says so and to try again shortly. A busy service is not an empty account.
      return <Callout tone="warning" role="status">{failure.said ?? 'The service is busy right now.'} Nothing was charged. Try again shortly.</Callout>;
    case 'out-of-credit':
      return (
        <Callout tone="danger" role="alert" actions={failure.billingUrl
          ? <Button variant="primary" size="sm" onClick={() => { void (window as any).claude.shell.openExternal(failure.billingUrl); }}>Open billing page</Button>
          : undefined}>
          {failure.said ?? 'The account is out of credit.'} Nothing was charged.
        </Callout>
      );
    case 'not-set-up':
      return (
        <Callout tone="danger" role="alert" actions={<Button variant="primary" size="sm" onClick={() => window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'))}>Open Cloud providers</Button>}>
          {failure.said ?? 'This account isn’t set up for that maker yet.'} Nothing was charged.
        </Callout>
      );
    default:
      // Unknown cause: general, non-committal, with Report bug (docs/error-message-standards.md). The service's own words go under Details.
      return <ErrorState title="Making the picture didn’t work" explainer="Something went wrong while making it, and the cause isn’t known." details={failure.detail} onReportBug={onReport} />;
  }
}

/** The "may have been charged" line. FIXED-BY-DECK (maybe-charged): says so, with Clear. Clear exists only when main can clear that charge. */
function MaybeChargedLine({ sessionId, mc }: { sessionId: string; mc: MaybeCharged }) {
  const [cleared, setCleared] = useState(false);
  const [busy, setBusy] = useState(false);
  const clear = useCallback(async () => {
    if (!mc.chargeId) return;
    setBusy(true);
    const ok = await clearUnconfirmedCharge(sessionId, mc.chargeId);
    setBusy(false);
    if (ok) setCleared(true);
  }, [sessionId, mc.chargeId]);
  if (cleared) return null;
  return (
    <div className="mt-2 flex items-center gap-2 text-2xs text-fg-muted" role="status">
      <span className="min-w-0 flex-1">May have been charged — check your {mc.service ?? 'service'} account.</span>
      {mc.chargeId && canClearUnconfirmed() && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void clear()}>Clear</Button>}
    </div>
  );
}

const OneResult = memo(function OneResult({ tool, sessionId }: { tool: ToolCallState; sessionId: string }) {
  const outcome = useMemo(() => mediaOutcome(tool), [tool.toolName, tool.status, tool.response, tool.error]); // eslint-disable-line react-hooks/exhaustive-deps -- only these fields are read
  const [report, setReport] = useState(false);
  if (!outcome) return null;
  if (outcome.kind === 'picture') return <PictureResult sessionId={sessionId} mediaId={outcome.mediaId} />;
  return (
    <div className="mt-2 space-y-1">
      {outcome.failure && <FailureNotice failure={outcome.failure} onReport={() => setReport(true)} />}
      {outcome.maybeCharged && <MaybeChargedLine sessionId={sessionId} mc={outcome.maybeCharged} />}
      {report && outcome.failure && <BugReportPopup open onClose={() => setReport(false)} context={{ surface: 'Making a picture', error: outcome.failure.detail }} />}
    </div>
  );
});

/** Every finished media call of a bubble, in order. */
export function MediaResults({ tools, sessionId }: { tools: ToolCallState[]; sessionId: string }) {
  return <>{tools.map((t) => <OneResult key={t.toolUseId} tool={t} sessionId={sessionId} />)}</>;
}

/** Does this call draw as a media result (so the bubble pulls it out of its tool group)? */
// WHY a plain boolean, not a type guard: a guard narrows the tool to `never` on its false branch, which AssistantTurnBubble's later checks trip over.
export function drawsAsMediaResult(tool: ToolCallState | undefined): boolean {
  return !!tool && mediaOutcome(tool) !== null;
}
