// Lets go of what a window's page was watching when that page is gone. A crashed, closed or reloaded page never says so.
import type { MainChannelCtx } from './channel-def';

type Sender = NonNullable<MainChannelCtx['sender']>;
const pages = new Map<number, { number: number; releases: Set<(windowId: number) => void> }>();

/** The number of the page this window shows now; it moves on when the page does. `release` runs whenever that happens. */
export function pageOf(sender: Sender, release: (windowId: number) => void): number {
  const known = pages.get(sender.id);
  if (known) { known.releases.add(release); return known.number; }
  const page = { number: 0, releases: new Set([release]) };
  pages.set(sender.id, page);
  const gone = () => { page.number++; for (const r of page.releases) r(sender.id); };
  sender.once?.('destroyed', () => { pages.delete(sender.id); gone(); });
  // A reload keeps the window id and never fires 'destroyed'.
  sender.on?.('did-start-navigation', (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
    if (details?.isMainFrame && !details.isSameDocument) gone();
  });
  sender.on?.('render-process-gone', gone);
  return page.number;
}

/** False when the page that asked is gone: what it asked for must not be left to the next one. */
export const stillOnPage = (sender: Sender, number: number): boolean => pages.get(sender.id)?.number === number;
