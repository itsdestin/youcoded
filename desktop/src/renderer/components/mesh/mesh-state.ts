// The Mesh's state for a screen: asked once, then whatever the computer pushes. The one place any screen asks for it.
import type { MeshState } from '../../../shared/mesh-devices-types';

export function followMeshState(cb: (state: MeshState | undefined) => void, onError: (cause: unknown) => void = () => {}): () => void {
  const b = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!b?.state) return () => {};
  let live = true;
  let pushed = false;
  const off = b.onStateChanged?.((state) => { pushed = true; if (live) cb(state); });
  // (an answer that arrives after a push is the older news)
  const ask = (again = false): void => { void b.state().then((state) => { if (live && !pushed) cb(state); }, (cause) => { if (live) { onError(cause); if (again) setTimeout(() => { if (live) ask(); }, 5_000); } }); };
  ask(true); // one more try if the first fails; after that the push
  // the app's poke: a device added or removed, a chat moved
  const offPoke = b.onNoticesChanged?.(() => ask());
  return () => { live = false; off?.(); offPoke?.(); };
}
