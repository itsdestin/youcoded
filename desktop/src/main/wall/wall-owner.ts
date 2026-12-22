// wall-owner.ts — closes a window's walled documents whenever the window can no longer be holding them.
//
// WHY (same rule as pages/page-owner.ts watchSender): a window that was reloaded (Ctrl+R), whose renderer crashed, or that
// was destroyed has lost the frames those documents were for, and a document left behind would count against its cap
// forever. Main-frame, cross-document navigation only: a page's own iframe or an in-page hash change must not close them.
// Registered once per window, on its first wall:open.
import { windowOwnerKey, type SenderLike } from '../pages/page-owner';
import type { WallRegistry } from './wall-registry';

const watched = new WeakMap<WallRegistry, Set<number>>();

export function watchWallOwner(registry: Pick<WallRegistry, 'closeOwner'>, sender: SenderLike): void {
  const key = registry as WallRegistry;
  const ids = watched.get(key) ?? watched.set(key, new Set()).get(key)!;
  if (ids.has(sender.id)) return;
  ids.add(sender.id);
  const owner = windowOwnerKey(sender.id);
  const gone = () => registry.closeOwner(owner);
  sender.once('destroyed', () => { gone(); ids.delete(sender.id); });
  sender.on('did-start-navigation', (d) => { if (d?.isMainFrame && !d.isSameDocument) gone(); });
  sender.on('render-process-gone', gone);
}
