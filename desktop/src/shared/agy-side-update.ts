// agy-side-update.ts — the payload of the `agy:side-update` push: everything an Antigravity chat's stream carries that is NOT a
// transcript line (the translator's side updates, minus permission asks, which travel as hook:event cards, and the title,
// which goes through the existing rename path). Types only: the renderer (slice 2b) draws them; main publishes them.
// WHY a payload of its own: no existing push fits - session:live's kinds are Claude/native facts the renderer switches over exhaustively.
import type { AgyConfigState } from './agy-model-types';
import type { AcpCommand, AcpPlanEntry, AcpTurnUsage } from '../main/agy/acp-types';

type AgySideUpdate =
  | { kind: 'usage'; used?: number; size?: number; turnUsage?: AcpTurnUsage }
  | { kind: 'commands'; commands: AcpCommand[] }
  | { kind: 'mode'; currentModeId: string }
  /** The family and thinking level this chat is on, and the levels its family offers (sent after every start/resume and every switch). */
  | ({ kind: 'config' } & AgyConfigState)
  | { kind: 'plan'; entries: AcpPlanEntry[] }
  /** Resume found agy no longer had the conversation: a new one was started and seeded from YouCoded's saved copy (`omitted` oldest lines were cut for size). Draw one "context restored" note; do NOT replay history. */
  | { kind: 'context-restored'; included: number; omitted: number }
  /** agy refused a message the screen already showed (its `uuid` line was written at send time): the renderer slice holds `text` back instead of leaving it as a sent bubble. */
  | { kind: 'message-undelivered'; uuid: string; text: string }
  /** agy asked a question in a form the question card cannot draw; it was declined. Draw one note, or the person never knows they were asked. */
  | { kind: 'question-skipped' }
  /** A turn ended for a reason other than `end_turn` (refusal, max_tokens, ...): the unmissable copy of the turn-complete's stopReason. */
  | { kind: 'abnormal-stop'; stopReason: string }
  /** An update kind this build does not know, carried so drift is visible. */
  | { kind: 'unknown'; updateKind: string };

export type AgySideUpdateEvent = { sessionId: string; update: AgySideUpdate };
