// The way from the model list and the Marketplace to Settings → Specialists → Other agents.
import { KNOWN_LINKED_AGENTS } from '../../shared/linked-agents';
import { SPECIALIST_SETTINGS_EVENT } from './SpecialistModelUnavailable';

let requested = false;

export function showOtherAgents(): void {
  requested = true;
  window.dispatchEvent(new CustomEvent(SPECIALIST_SETTINGS_EVENT));
}

/** True once, for the block that was asked for. */
export function takeOtherAgentsRequest(): boolean {
  const asked = requested;
  requested = false;
  return asked;
}

/** The outside agent a search names, when it names one: a search of models or add-ons shows neither, so someone
 *  looking for the Codex or OpenCode PROGRAM would take a result for it. A short fragment ("code", "gemini") is not a name. */
export function agentSearched(q: string): string | null {
  const hit = KNOWN_LINKED_AGENTS.find(({ name }) => {
    const n = name.toLowerCase();
    return q === n || (q.length >= 5 && n.startsWith(q) && n !== 'gemini cli');
  });
  return hit?.name ?? null;
}
