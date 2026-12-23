import type { SessionLive } from '../../shared/session-live-types';
import { routeSessionLive, type TranscriptBatcher } from './transcript-batch';
import { claudeAliasForModelId } from '../../shared/model-ids';
import { setScreenInputBlock } from './screen-input-store';
import { setNativeStartup } from './native-startup-store';
import { setLimitResume } from './limit-resume-store';

export interface SessionLiveDeps {
  batcher: Pick<TranscriptBatcher, 'push'>;
  /** This screen's own reading of the context window, for the compaction note. */
  contextTokens(sessionId: string): number | null;
  /** A native session (model is a binding id, not a Claude alias)? */
  isNative(sessionId: string): boolean;
  /** The status-bar chip's model for a Claude Code session. */
  setChipModel(sessionId: string, alias: string): void;
  /** The session's own record of its model (the All Sessions menu labels from it). */
  setSessionModel(sessionId: string, model: string): void;
}

/** Everything a screen does with one `session:live` push. Outside App so a test can drive it. */
export function applySessionLive(live: SessionLive, deps: SessionLiveDeps): void {
  if (!live?.sessionId) return;
  // Straight to the gates' store, not the frame batcher: a gate reads it at the instant of a send.
  if (live.kind === 'input-block') { setScreenInputBlock(live.sessionId, live.block); return; }
  if (live.kind === 'native-startup') { setNativeStartup(live.sessionId, live.state); return; }
  if (live.kind === 'limit-resume') { setLimitResume(live.sessionId, live.limit); return; }
  routeSessionLive(live, { batcher: deps.batcher, contextTokens: deps.contextTokens });
  if (live.kind !== 'model') return;
  const native = deps.isNative(live.sessionId);
  const alias = native ? live.model : claudeAliasForModelId(live.model);
  if (!alias) return;
  if (!native) deps.setChipModel(live.sessionId, alias);
  deps.setSessionModel(live.sessionId, alias);
}
