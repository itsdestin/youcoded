// agy-side-update.ts — the payload of the `agy:side-update` push: everything an Antigravity chat's stream carries that is NOT a
// transcript line (the translator's side updates, minus permission asks, which travel as hook:event cards, and the title,
// which goes through the existing rename path). Types only: the renderer draws them; main publishes them.
// WHY a payload of its own: no existing push fits - session:live's kinds are Claude/native facts the renderer switches over exhaustively.
import type { AgyConfigState } from './agy-model-types';
import type { AcpCommand, AcpPlanEntry } from '../main/agy/acp-types';

export type AgySideUpdate =
  | { kind: 'usage'; used?: number; size?: number }
  | { kind: 'commands'; commands: AcpCommand[] }
  | { kind: 'mode'; currentModeId: string }
  /** A mode chosen while a reply runs counts from the next message (agy 1.6.0, v160-auto-midturn): which one, or null once that reply ended. */
  | { kind: 'mode-later'; mode: string | null }
  /** The family and thinking level this chat is on, and the levels its family offers (sent after every start/resume and every switch). */
  | ({ kind: 'config' } & AgyConfigState)
  | { kind: 'plan'; entries: AcpPlanEntry[] }
  /** Resume found agy no longer had the conversation: a new one was started and seeded from YouCoded's saved copy (`omitted` oldest lines were cut for size). Draw one "context restored" note; do NOT replay history. */
  | { kind: 'context-restored'; included: number; omitted: number }
  /** agy refused a message the screen already showed (its `uuid` line was written at send time): the renderer slice holds `text` back instead of leaving it as a sent bubble. */
  | { kind: 'message-undelivered'; uuid: string; text: string }
  /** agy asked a question in a form the question card cannot draw; it was declined. Draw one note, or the person never knows they were asked. */
  | { kind: 'question-skipped' };

export type AgySideUpdateEvent = { sessionId: string; update: AgySideUpdate };
