// The way from the model list to Settings → Specialists → Other agents.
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
