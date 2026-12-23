// Sign in with ChatGPT: the account state the renderer shows and the channels it calls. No Node/Electron imports.
// A state machine, not a boolean: sign-in is a browser round-trip, so "waiting" is a real visible state.

import { formatTime12, formatDayLong, formatMonthDay } from './time-format';

/** OpenAI's upgrade page (the URL the Codex CLI's limit error names); the plan-limit card's button opens it. */
export const CHATGPT_UPGRADE_URL = 'https://chatgpt.com/explore/pro';

/** One rolling usage window. Same shape as Claude's (`SubscriptionUsage`, usage-snapshot.ts) so one recipe draws either plan. */
export interface ChatGptUsageWindow { utilization: number; resets_at: string }

export interface ChatGptUsage {
  five_hour?: ChatGptUsageWindow;
  seven_day?: ChatGptUsageWindow;
  /** Windows that are neither 5 hours nor 7 days, tagged with their length: the free plan has only one 30-day window.
   *  pruneExpiredUsage (state/usage-snapshot.ts) ages these out like the other two. */
  other?: Array<ChatGptUsageWindow & { minutes: number }>;
}

/** How the app reaches the plan. 'codex' borrows the Codex CLI's identity (usage bars, any plan); 'official' is OpenAI's
 *  Sign in with ChatGPT (no usage source, Plus/Pro), built but off until the Codex route stops working. */
export type ChatGptRouteName = 'codex' | 'official';

export type ChatGptAccountStatus =
  /** `reauth`: the sign-in was made on the other route. `expired`: the app deleted a sign-in OpenAI refused to renew, so the
   *  card says "expired" rather than "Not signed in". */
  | { state: 'signed-out'; reauth?: boolean; expired?: boolean; /** Why the last browser sign-in ended without one. */ signInFailed?: string }
  /** The browser tab is open; we are waiting for OpenAI's callback. */
  | { state: 'waiting' }
  | {
      state: 'signed-in';
      email: string;
      /** OpenAI's plan name ('plus', 'pro', …), free-form because they rename plans. '' on the official route. */
      plan: string;
      usage?: ChatGptUsage | null;
      /** Absent means 'codex' (a status from a build before routes existed). */
      route?: ChatGptRouteName;
    }
  /** Signed in but refused; `reason` is OpenAI's own text, never a guess. */
  | { state: 'blocked'; email: string; reason: string };

/**
 * The one sentence for an exhausted plan window; the renderer's plan-limit card keys on it (isChatGptLimitMessage).
 * `windowLabel` comes from chatgpt-oauth.ts's windowLabel(); a plain string so a new window still reads as a sentence.
 * The reset is written: 5-hour, clock time only (approved wording, keep byte-identical); up to 7 days, the day spelled
 * out like the 7-day status chip; longer, month and day.
 */
export function chatGptLimitMessage(windowLabel: string, resetsAt: string): string {
  const t = Date.parse(resetsAt);
  // The status chip's own formatter, so card and chip agree: a locale-following call prints "18:43" on many machines.
  const when = Number.isFinite(t) ? formatTime12(new Date(t)) : 'later';
  // Approved wording.
  return `You have reached ChatGPT's ${windowLabel} session limit (Resets ${resetDayPrefix(windowLabel, t)}@ ${when}).`;
}

/** The "Tuesday " / "Oct 3 " before "@ 6:43pm", or '' for the 5-hour window and an unparsable reset. */
function resetDayPrefix(windowLabel: string, t: number): string {
  if (windowLabel === '5-hour' || !Number.isFinite(t)) return '';
  const d = new Date(t);
  const days = /^(\d+)-day$/.exec(windowLabel);
  if (days && Number(days[1]) > 7) return `${formatMonthDay(d)} `;
  return `${formatDayLong(d)} `;
}

export function isChatGptLimitMessage(message: string | null | undefined): boolean {
  return !!message && /ChatGPT's .* session limit/.test(message);
}

/** ChatGPT's own usage page: what is left, and how much of the plan YouCoded may use. */
export const CHATGPT_MANAGE_USAGE_LINK = 'https://chatgpt.com/settings/usage';

/** The official route's limit (`subscription_sharing_usage_limit_exceeded`). It names no window or reset, and OpenAI says
 *  not to infer either: the cap may be YouCoded's own share. */
export const CHATGPT_APP_LIMIT_MESSAGE =
  "You have reached the ChatGPT usage YouCoded is allowed. See what's left, or raise YouCoded's share, in ChatGPT's usage settings.";

export function isChatGptAppLimitMessage(message: string | null | undefined): boolean {
  return message === CHATGPT_APP_LIMIT_MESSAGE;
}

/** Human plan label: 'plus' → 'ChatGPT Plus'. Unknown strings pass through
 *  title-cased so a renamed plan still reads as a name, not as a code. */
export function chatGptPlanLabel(plan: string): string {
  const p = plan.trim();
  if (!p) return 'ChatGPT';
  return `ChatGPT ${p.charAt(0).toUpperCase()}${p.slice(1)}`;
}
