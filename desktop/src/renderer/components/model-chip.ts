// The StatusBar model chip and "may this session cycle CC aliases?", in one place.
import type { ModelAlias, ModelChip } from './StatusBar';
import { nativeModelLabel } from '../../shared/native-model-label';
import type { AgyConfigState } from '../../shared/agy-model-types';
import { isClaudeCode } from '../../shared/session-capabilities';

export interface ModelChipSession {
  provider?: string;
  model?: string;
}

/** Native sessions show their bound model id: it matches no Claude alias, so the alias matcher
 *  would show a red "Model unknown". Undefined when nothing honest to show (no session, or no
 *  binding yet). */
export function modelChipFor(
  session: ModelChipSession | undefined,
  currentModel: ModelAlias | 'unknown',
): ModelChip | undefined {
  // A shell session runs no model: never hand it to the Claude alias matcher.
  if (session?.provider === 'shell') return undefined;
  // Never the Claude alias matcher. This label shows only before agy reports (agyChipWords takes
  // over); `neutral` so the mark is never guessed from the model id.
  if (session?.provider === 'antigravity') {
    return { kind: 'native', label: 'Antigravity', modelId: session.model ?? 'Antigravity', neutral: true };
  }
  if (session?.provider === 'native') {
    if (!session.model) return undefined;
    return { kind: 'native', label: nativeModelLabel(session.model), modelId: session.model };
  }
  return currentModel === 'unknown' ? { kind: 'unknown' } : { kind: 'alias', alias: currentModel };
}

/** agy's family name plus its level as "effort"; just "Antigravity" before agy reports. */
export function agyChipWords(config: AgyConfigState | undefined): { name: string; effort?: string } {
  if (!config) return { name: 'Antigravity' };
  return config.level ? { name: config.family.name, effort: `${config.level.name} effort` } : { name: config.family.name };
}

/** Whether Shift+Space may act. Only Claude Code: a shell would run `/model` as a command,
 *  and native has no PTY but would still relabel the chip and write the global preference. */
export function supportsAliasCycling(session: ModelChipSession | undefined): boolean {
  return isClaudeCode(session?.provider);
}
