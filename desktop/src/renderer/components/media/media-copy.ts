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

/** "Nano Banana 2.1, from Google" (the paying account's own name when there are several). */
export function makerName(m: MediaAskMaker): string {
  return `${m.label}, from ${m.service}${m.accountLabel ? ` (${m.accountLabel})` : ''}`;
}
/** The same in the picker, with the price that tells them apart. */
export function makerOptionLabel(m: MediaAskMaker): string {
  return `${makerName(m)} · ${priceText(m)}`;
}

/** The Cost row. An unknown price says so, never $0. */
export function costText(m: MediaAskMaker): string {
  const account = `your ${m.accountLabel ?? m.service} account`;
  return m.priceKnown ? `${priceText(m).replace(/^./, (c) => c.toUpperCase())}, charged to ${account}` : `Price not known yet, charged to ${account}`;
}

/** A limit as a person says it: $5, $10 (cents only when there are some). */
export function limitText(usd: number): string {
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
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
  return `This chat has reached its ${limitText(limitUsd)} limit for pictures, videos and sound.`;
}
/** Shown on the limit card when no higher limit is on offer (Continue is then switched off). */
export const NO_HIGHER_LIMIT = 'No higher limit is on offer for this chat right now.';
