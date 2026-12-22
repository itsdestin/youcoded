// The words and small rules for the media cards.
import type { MediaAskFact, MediaAskMaker } from '../../../shared/media-types';

/** Dollars for a card. Under a cent says "under 1¢" (never "$0.00", which reads as free); unknown never shows a number.
 *  Same rule as main/media/format.ts (the renderer cannot import main). */
export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return 'price unknown';
  if (usd > 0 && usd < 0.005) return 'under 1¢';
  return `$${usd.toFixed(2)}`;
}

/** "about $0.03" / "$0.03" / "price unknown" for one maker row. */
function priceText(m: Pick<MediaAskMaker, 'priceUsd' | 'priceKnown' | 'approximate'>): string {
  if (!m.priceKnown) return 'price unknown';
  const t = formatUsd(m.priceUsd);
  return m.approximate && !t.startsWith('under') ? `about ${t}` : t;
}

/** The label a maker row shows in the picker: "Nano Banana 2.1 · Google · about $0.03" (the paying account's own name after the service when there are several). */
export function makerOptionLabel(m: MediaAskMaker): string {
  return [m.label, m.service, m.accountLabel, priceText(m)].filter(Boolean).join(' · ');
}

/** A limit as a person says it: $5, $10 (cents only when there are some). */
export function limitText(usd: number): string {
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}

/** The note under the request: the cost and who is charged, plus what "Allow for this chat" covers. */
export function approveNote(maker: MediaAskMaker | undefined, limitUsd: number | undefined, media: MediaAskFact['media'] = 'picture', canAllowChat = true): string {
  const cost = !maker ? '' : !maker.priceKnown ? 'The price is not known yet.' : `It costs ${priceText(maker)}, charged to your ${maker.accountLabel ?? maker.service} account.`;
  const cover = `“Allow for this chat” covers more ${media === 'video' ? 'videos' : media === 'sound' ? 'sounds' : 'pictures'}${limitUsd !== undefined ? ` up to this chat’s ${formatUsd(limitUsd)} limit` : ''}.`;
  // Dropped when the button is not offered (a picture from outside the project).
  return [cost, canAllowChat ? cover : ''].filter(Boolean).join(' ');
}

/** Header line of the approve card. */
export function approveLabel(fact: Pick<MediaAskFact, 'edit' | 'media'>): string {
  const what = fact.media === 'sound' ? 'a sound' : fact.media === 'video' ? 'a video' : 'a picture';
  return `${fact.edit ? 'Changing' : 'Making'} ${what}`;
}

/** The card-by-kind words. */
const NOTICE_TEXT = {
  'chatgpt-only': 'Your ChatGPT plan only includes image generation on chatgpt.com. To generate images here, please connect a paid image provider.',
  'no-provider': 'Making images here needs a paid image provider. Connect one to continue.',
} as const;
/** The notice sentence for a kind of making. */
export function noticeText(kind: 'chatgpt-only' | 'no-provider', media: MediaAskFact['media']): string {
  if (media === 'sound') return 'Making sounds here needs a paid sound provider. Connect one to continue.';
  return media === 'video' ? 'Making videos here needs a paid video provider. Connect one to continue.' : NOTICE_TEXT[kind];
}
export const LIMIT_LABEL = 'Spending limit reached';
export function limitSentence(limitUsd: number): string {
  // The comma before "and audio" is deliberate.
  return `This chat has reached its ${limitText(limitUsd)} spending limit for image, video, and audio generation.`;
}
/** Shown on the limit card when no higher limit is on offer (Continue is then switched off). */
export const NO_HIGHER_LIMIT = 'No higher limit is on offer for this chat right now.';
