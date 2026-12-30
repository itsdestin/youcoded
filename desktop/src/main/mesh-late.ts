// The Mesh, loaded only when this computer needs it: with it off nothing here pulls mesh/ code in.
import { noteMeshStarting } from './mesh/active';
import type { AutomationMesh } from './mesh/automations-port';
import { meshNeeded } from './mesh-switch';

let tell: (needed: boolean) => void;
const needed = new Promise<boolean>((resolve) => { tell = resolve; });

/** The app's and the phone backend's one way to start the Mesh. */
export async function startMeshIfWanted(input: Parameters<typeof import('./mesh/boot-hook').startMeshIfEnabled>[0]): ReturnType<typeof import('./mesh/boot-hook').startMeshIfEnabled> {
  const wanted = await meshNeeded(input);
  tell(wanted);
  if (!wanted) { noteMeshStarting(Promise.resolve()); return null; }   // a chat start must not wait for a Mesh that is never coming
  return (await import('./mesh/boot-hook')).startMeshIfEnabled(input);
}

/** The automations engine's view of the Mesh. A computer that needs none answers as one with no Mesh, without loading it. */
export function lateAutomationMesh(): AutomationMesh {
  let loaded: Promise<AutomationMesh | null> | null = null;
  let mesh: AutomationMesh | null = null;
  const port = (): Promise<AutomationMesh | null> => (loaded ??= needed.then(async (yes) => (mesh = yes ? (await import('./mesh/boot-hook')).automationMesh() : null)));
  return {
    now: () => mesh?.now() ?? Date.now(),
    peers: async () => (await port())?.peers() ?? null,
    records: async (quick) => (await port())?.records(quick) ?? { caughtUp: false, list: [] },
    write: async (id, fields) => (await port())?.write(id, fields) ?? false,
    ask: async (device, body) => (await port())?.ask(device, body) ?? null,
    answerWith: (fn) => { void port().then((m) => m?.answerWith(fn)); },
    leftSet: async () => (await port())?.leftSet() ?? false,
    forget: async (id) => { await (await port())?.forget(id); },
  };
}
