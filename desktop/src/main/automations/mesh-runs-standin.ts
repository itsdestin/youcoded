// MESH-STANDIN(P15): no set of devices, so every automation runs on the engine's own path. Replaced by the Mesh half.
import type { AutomationMesh } from './mesh-runs';

export const automationMesh = (): AutomationMesh => ({
  peers: async () => null,
  records: async () => ({ caughtUp: false, list: [] }),
  write: async () => false,
  ask: async () => null,
  answerWith: () => undefined,
});
