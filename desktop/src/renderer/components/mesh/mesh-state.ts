// The Mesh's state for a screen: asked once, then whatever the computer pushes. The one place any screen asks for it.
import type { MeshState } from '../../../shared/mesh-devices-types';

export function followMeshState(cb: (state: MeshState | undefined) => void, onError: (cause: unknown) => void = () => {}): () => void {
  const b = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!b?.state) return () => {};
  let live = true;
  let pushed = false;
  const off = b.onStateChanged?.((state) => { pushed = true; if (live) cb(state); });
  // (an answer that arrives after a push is the older news)
  const ask = (): void => { void b.state().then((state) => { if (live && !pushed) cb(state); }, (cause) => { if (live) onError(cause); }); };
  ask();
  // the app's poke: a device added or removed, a chat moved
  const offPoke = b.onNoticesChanged?.(ask);
  // WHY a timer for now: the computer does not push the state yet. It goes when the push does.
  const again = setInterval(() => { if (!document.hidden) ask(); }, 5_000);
  return () => { live = false; off?.(); offPoke?.(); clearInterval(again); };
}
