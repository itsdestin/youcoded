// Writing and reading the media outcome line (card 267, G4). The format is documented in media-types.ts; this is the only code that knows it.
// Shared so main (writes it) and the renderer (reads it) can never disagree about the grammar.
import { MEDIA_OUTCOME_KINDS, MEDIA_SERVICES, type MediaOutcomeKind, type MediaOutcomeLine, type MediaServiceKey } from './media-types';

const KEY_ORDER = ['kind', 'charged', 'id', 'service', 'charge', 'billing', 'verify'] as const;
const VALUE = /^[A-Za-z0-9_-]{1,80}$/;
// WHY end-anchored: only the LAST line counts, so a sentence a service sends back (which sits before it) can never forge an outcome.
const LINE = /(?:^|\n)\[media((?: [a-z]+=[A-Za-z0-9_-]+)+)\]\s*$/;

export function formatMediaLine(o: MediaOutcomeLine): string {
  const parts: string[] = [];
  for (const k of KEY_ORDER) { const v = o[k]; if (v !== undefined) parts.push(`${k}=${v}`); }
  return `[media ${parts.join(' ')}]`;
}

/** The outcome a result ends with, or null when it has none (or a malformed one: nothing is guessed). */
export function parseMediaLine(text: string | undefined | null): MediaOutcomeLine | null {
  const m = typeof text === 'string' ? LINE.exec(text) : null;
  if (!m) return null;
  const kv: Record<string, string> = {};
  for (const pair of m[1].trim().split(' ')) {
    const i = pair.indexOf('=');
    const k = pair.slice(0, i), v = pair.slice(i + 1);
    if (!VALUE.test(v)) return null;
    kv[k] = v;
  }
  if (!(MEDIA_OUTCOME_KINDS as readonly string[]).includes(kv.kind)) return null;
  if (kv.charged !== 'none' && kv.charged !== 'maybe' && kv.charged !== 'yes') return null; // money is never guessed
  const service = (k: string): MediaServiceKey | undefined => ((MEDIA_SERVICES as readonly string[]).includes(kv[k]) ? (kv[k] as MediaServiceKey) : undefined);
  if (kv.id !== undefined && !/^m_[0-9a-f]{8,}$/.test(kv.id)) return null;
  if (kv.charge !== undefined && !/^ch_[0-9a-f-]{8,}$/.test(kv.charge)) return null;
  const out: MediaOutcomeLine = { kind: kv.kind as MediaOutcomeKind, charged: kv.charged };
  if (kv.id) out.id = kv.id;
  if (service('service')) out.service = service('service');
  if (kv.charge) out.charge = kv.charge;
  if (service('billing')) out.billing = service('billing');
  if (service('verify')) out.verify = service('verify');
  return out;
}

/** The human sentence without the machine line (what the chat may show as the service's words). */
export function stripMediaLine(text: string): string {
  return text.replace(LINE, '').trim();
}
