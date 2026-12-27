// The automations engine's view of the Mesh, loaded on first use: a static import here would load the Mesh's code before the app's first
// window for everyone, including people who never turn it on.
import type { AutomationMesh } from '../mesh/automations-port';

export function lateAutomationMesh(): AutomationMesh {
  let loaded: Promise<AutomationMesh> | null = null;
  const port = (): Promise<AutomationMesh> => (loaded ??= import('../mesh/boot-hook').then((m) => m.automationMesh()));
  return {
    peers: async () => (await port()).peers(),
    records: async () => (await port()).records(),
    write: async (id, fields) => (await port()).write(id, fields),
    ask: async (device, body) => (await port()).ask(device, body),
    answerWith: (fn) => { void port().then((m) => m.answerWith(fn)); },
    leftSet: async () => (await port()).leftSet(),
  };
}
