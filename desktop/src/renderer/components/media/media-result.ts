// Reading a media tool call's outcome for the chat. Pure.
// Classified ONLY from the machine line (shared/media-types.ts "The outcome line"), never the runner's
// sentences. No line: null, so it stays an ordinary tool card. The line carries only a service KEY; the page
// opened comes from our table, never from text a service or the assistant wrote.
import type { ToolCallState } from '../../../shared/types';
import { parseMediaLine, stripMediaLine } from '../../../shared/media-outcome';
import type { MediaServiceKey } from '../../../shared/media-types';

/** The app's OWN media tools: native make_*, or this app's relay `mcp__youcoded-media-<8 hex>__make_*`
 *  (mcp-socket-relay.ts). Another server's tool of that name must not draw as ours. */
const MEDIA_TOOL = /^(make_picture|make_sound|make_video|mcp__youcoded-media-[0-9a-f]{8}__make_(picture|sound|video))$/;
function isMediaPictureTool(toolName: string | undefined): boolean {
  return !!toolName && MEDIA_TOOL.test(toolName);
}
/** Which kind of making a tool name is (for the words of a failure notice). */
const whatOf = (toolName: string | undefined): 'picture' | 'sound' | 'video' => (toolName && /make_video$/.test(toolName) ? 'video' : toolName && /make_sound$/.test(toolName) ? 'sound' : 'picture');

export const SERVICE_NAMES: Record<MediaServiceKey, string> = { google: 'Google', openai: 'OpenAI', openrouter: 'OpenRouter' };
/** Every page a notice may open. Allow-listed: this is the only place an address for a media notice comes from. */
const BILLING_PAGES: Record<MediaServiceKey, string> = {
  openrouter: 'https://openrouter.ai/settings/credits',
  openai: 'https://platform.openai.com/settings/organization/billing/overview',
  google: 'https://aistudio.google.com/billing',
};
const VERIFY_PAGES: Partial<Record<MediaServiceKey, string>> = {
  openai: 'https://platform.openai.com/settings/organization/general',
};

type MediaFailureKind = 'refused' | 'out-of-credit' | 'not-set-up' | 'busy' | 'unknown';
export interface MediaFailure {
  kind: MediaFailureKind;
  /** The service's own words for kinds that state one, without the "Nothing was charged." tail (that is added only when the line says so). */
  said?: string;
  billingUrl?: string;
  verifyUrl?: string;
  /** true only when the line says no money moved: the one case where the notice may say "Nothing was charged." */
  nothingCharged: boolean;
  /** The runner's sentence, folded under Details for an unknown cause. */
  detail: string;
}
export interface MaybeCharged {
  /** "Google", "OpenAI", "OpenRouter": the service whose account to check. */
  service?: string;
  /** The ledger's charge id, so Clear can remove exactly that charge. Without it nothing can be cleared. */
  chargeId?: string;
}
export type MediaOutcome =
  | { kind: 'picture'; mediaId: string }
  /** A made sound: drawn as the sound box (play, wave, time). */
  | { kind: 'sound'; mediaId: string }
  /** A video job: the card (making, then the finished card, or what became of it) is drawn from the media id. */
  | { kind: 'video'; mediaId: string }
  | { kind: 'failure'; failure?: MediaFailure; maybeCharged?: MaybeCharged; /** Paid for and made, but it could not be saved here. */ unsaved?: true; /** Which kind of making failed, for the words. */ what?: 'picture' | 'sound' | 'video' };

/** The sentence(s) before "Nothing was charged." / "Billing page:" / "Try again shortly": what the service said, kept whole. */
function said(text: string): string {
  const cut = text.search(/\s+(Nothing was charged\.|It may have been charged|Billing page:|Try again shortly)/);
  return (cut >= 0 ? text.slice(0, cut) : text).trim();
}

// Memoised per tool call + state: the chat asks on every redraw and a finished result is final. Capped.
const MEMO_MAX = 300;
// The raw text is kept beside the answer and compared (a string compare is a pointer/length check), so a reused id with different text can never be served a stale answer.
const memo = new Map<string, { raw: string; out: MediaOutcome | null }>();

/** What the chat should draw for a finished media call, or null to leave the ordinary tool card. */
export function mediaOutcome(tool: Pick<ToolCallState, 'toolUseId' | 'toolName' | 'status' | 'response' | 'error'>): MediaOutcome | null {
  if (!isMediaPictureTool(tool.toolName)) return null;
  if (tool.status !== 'complete' && tool.status !== 'failed') return null;
  const key = `${tool.toolUseId}|${tool.toolName}|${tool.status}`;
  const raw = `${tool.error ?? ''}\u0000${tool.response ?? ''}`;
  const hit = memo.get(key);
  if (hit && hit.raw === raw) return hit.out;
  const out = classify(tool, whatOf(tool.toolName));
  memo.set(key, { raw, out });
  while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string);
  return out;
}

function classify(tool: Pick<ToolCallState, 'status' | 'response' | 'error'>, what: 'picture' | 'sound' | 'video'): MediaOutcome | null {
  const raw = (tool.error ?? tool.response ?? '').trim();
  const line = parseMediaLine(raw);
  if (!line) return null;
  if (line.kind === 'picture') return line.id ? { kind: 'picture', mediaId: line.id } : null;
  if (line.kind === 'sound') return line.id ? { kind: 'sound', mediaId: line.id } : null;
  if (line.kind === 'video') return line.id ? { kind: 'video', mediaId: line.id } : null;
  const text = stripMediaLine(raw);
  const maybeCharged: MaybeCharged | undefined = line.charged === 'maybe'
    ? { ...(line.service ? { service: SERVICE_NAMES[line.service] } : {}), ...(line.charge ? { chargeId: line.charge } : {}) } : undefined;
  const nothingCharged = line.charged === 'none';
  switch (line.kind) {
    case 'stopped': // Stopped before anything left: nothing failed, no notice. After it left: only the maybe-charged line.
      return maybeCharged ? { kind: 'failure', maybeCharged, ...(what !== 'picture' ? { what } : {}) } : null;
    case 'other':
      // Money moved: a picture paid for but not saved must say so.
      if (line.charged === 'yes') return { kind: 'failure', unsaved: true, what };
      return maybeCharged ? { kind: 'failure', maybeCharged, ...(what !== 'picture' ? { what } : {}) } : null;
    case 'declined':
      return null;
    default: {
      const failure: MediaFailure = {
        kind: line.kind, nothingCharged, detail: text,
        ...(line.kind === 'unknown' || line.kind === 'refused' ? {} : { said: said(text) }),
        ...(line.kind === 'out-of-credit' && line.billing ? { billingUrl: BILLING_PAGES[line.billing] } : {}),
        ...(line.kind === 'not-set-up' && line.verify && VERIFY_PAGES[line.verify] ? { verifyUrl: VERIFY_PAGES[line.verify] } : {}),
      };
      return { kind: 'failure', failure, ...(maybeCharged ? { maybeCharged } : {}), ...(what !== 'picture' ? { what } : {}) };
    }
  }
}
