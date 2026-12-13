// Reading a media tool call's outcome for the chat (card #267, design §8). Pure: no React, no bridge.
//
// WHY the renderer reads the TEXT of the result: the design (§8) keeps anything structured out of the model's reply and the transcript, so the
// only things a screen is given are the tool name and the result sentence the runner wrote (main/media/runner.ts: "Saved <name>; cost $x;
// media id m_…", and one fixed sentence shape per failure). The media id is then looked up in main (media:info / media:read); no file path
// from a transcript is ever opened.
// WHY anything unrecognised is left alone (null): a result this file cannot place keeps its ordinary tool card, so a wrong guess is never drawn
// as if it were fact (docs/error-message-standards.md).
import type { ToolCallState } from '../../../shared/types';

/** make_picture (native) or the same tool through the Claude Code relay (mcp__<server>__make_picture). Pictures only: sound and video come with their own tasks. */
const PICTURE_TOOL = /(^|__)make_picture$/;
function isMediaPictureTool(toolName: string | undefined): boolean {
  return !!toolName && PICTURE_TOOL.test(toolName);
}

const MEDIA_ID = /\bmedia id (m_[0-9a-f]{8,})/;
function mediaIdOf(text: string | undefined): string | null {
  return (text && MEDIA_ID.exec(text)?.[1]) || null;
}

type MediaFailureKind = 'refused' | 'out-of-credit' | 'not-set-up' | 'busy' | 'unknown';
export interface MediaFailure {
  kind: MediaFailureKind;
  /** The service's own sentence, for kinds that state one ("OpenRouter is out of credit."). */
  said?: string;
  billingUrl?: string;
  /** The raw result sentence, folded under Details for an unknown cause. */
  detail: string;
}
export interface MaybeCharged {
  /** "Google", "OpenAI", "OpenRouter": the service whose account to check. */
  service?: string;
  /** The ledger's charge id when the result carries one (main side; see the report). Without it nothing can be cleared. */
  chargeId?: string;
}
export type MediaOutcome =
  | { kind: 'picture'; mediaId: string }
  | { kind: 'failure'; failure?: MediaFailure; maybeCharged?: MaybeCharged };

const MAYBE_CHARGED = /may have been charged\s*[—-]\s*check your (.+?) account/i;
const CHARGE_ID = /\bcharge id (ch_[0-9a-f-]{8,})/i;
const BILLING = /Billing page: (https?:\/\/[^\s)]+?)\.?(?:\s|$|\()/;
const firstSentence = (t: string) => /^(.+?[.!?])(\s|$)/.exec(t.trim())?.[1] ?? t.trim();

/** What the chat should draw for a finished media call, or null to leave the ordinary tool card. */
export function mediaOutcome(tool: Pick<ToolCallState, 'toolName' | 'status' | 'response' | 'error'>): MediaOutcome | null {
  if (!isMediaPictureTool(tool.toolName)) return null;
  if (tool.status === 'complete') {
    const id = mediaIdOf(tool.response);
    return id ? { kind: 'picture', mediaId: id } : null;
  }
  if (tool.status !== 'failed') return null;
  const text = (tool.error ?? tool.response ?? '').trim();
  if (!text) return null;
  const mc = MAYBE_CHARGED.exec(text);
  const maybeCharged: MaybeCharged | undefined = mc ? { service: mc[1], ...(CHARGE_ID.exec(text) ? { chargeId: CHARGE_ID.exec(text)![1] } : {}) } : undefined;
  // The user pressed Stop after the request left: no failure notice (nothing failed), only the maybe-charged line.
  if (/^Canceled after the request was sent/i.test(text)) return { kind: 'failure', ...(maybeCharged ? { maybeCharged } : {}) };
  // Stopped before anything was sent, or other plain refusals the assistant explains in the chat: ordinary card.
  if (/^Canceled/i.test(text)) return null;
  const detail = text;
  let failure: MediaFailure | undefined;
  if (/^The service refused the request, nothing charged/i.test(text)) failure = { kind: 'refused', detail };
  else if (BILLING.test(text) || /is out of credit\./i.test(text)) failure = { kind: 'out-of-credit', said: firstSentence(text), ...(BILLING.exec(text) ? { billingUrl: BILLING.exec(text)![1] } : {}), detail };
  else if (/^This account isn't set up for /i.test(text)) failure = { kind: 'not-set-up', said: firstSentence(text), detail };
  else if (/\bis busy right now\./i.test(text)) failure = { kind: 'busy', said: firstSentence(text), detail };
  // The runner's own service-failure shapes (every one says whether money moved). A result of any other shape is not guessed at.
  else if (maybeCharged || /Nothing was charged\./i.test(text) || /^The request failed:/i.test(text)) failure = { kind: 'unknown', detail };
  if (!failure && !maybeCharged) return null;
  return { kind: 'failure', ...(failure ? { failure } : {}), ...(maybeCharged ? { maybeCharged } : {}) };
}
