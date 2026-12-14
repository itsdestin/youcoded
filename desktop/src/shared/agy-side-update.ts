// agy-side-update.ts — the payload of the `agy:side-update` push: everything an Antigravity chat's stream carries that is NOT a
// transcript line (the translator's side updates, minus permission asks, which travel as hook:event cards, and the title,
// which goes through the existing rename path). Types only: the renderer (slice 2b) draws them; main publishes them.
// WHY a payload of its own: no existing push fits - session:live's kinds are Claude/native facts the renderer switches over exhaustively.
import type { AcpCommand, AcpPlanEntry, AcpTurnUsage } from '../main/agy/acp-types';

export type AgySideUpdate =
  | { kind: 'usage'; used?: number; size?: number; turnUsage?: AcpTurnUsage }
  | { kind: 'commands'; commands: AcpCommand[] }
  | { kind: 'mode'; currentModeId: string }
  | { kind: 'config-options'; configOptions: unknown[] }
  | { kind: 'plan'; entries: AcpPlanEntry[] }
  /** A turn ended for a reason other than `end_turn` (refusal, max_tokens, ...): the unmissable copy of the turn-complete's stopReason. */
  | { kind: 'abnormal-stop'; stopReason: string }
  /** An update kind this build does not know, carried so drift is visible. */
  | { kind: 'unknown'; updateKind: string };

export type AgySideUpdateEvent = { sessionId: string; update: AgySideUpdate };
