// The marketplace's Pages tab: every page other people have published, read from the marketplace's own list.
// Page install and listing parts stay under components/pages/ (the sharing work owns them); this only mounts them.
import { useCallback, useEffect, useState } from 'react';
import MarketplaceCard from './MarketplaceCard';
import MarketplaceGrid from './MarketplaceGrid';
import { Callout, EmptyState, ErrorState, LoadingState } from '../ui';
import { ListingDetails } from '../pages/sharing/ShareDesignsR2';
import { AddFlow } from '../pages/sharing/PageAdd';
import { signInName } from '../pages/sharing/SharePieces';
import { pageShareBridge } from '../pages/sharing/use-page-share';
import { useScreenOpen } from '../../shoot-mode';
import { useNetworkOnline } from '../../hooks/useNetworkOnline';
import type { ListingView } from '../../../shared/page-share-types';
import type { SkillEntry } from '../../../shared/types';

export type PagesBrowse =
  /** `pages: null`: this marketplace has no list of pages yet. */
  | { kind: 'ready'; pages: ListingView[] | null; offline: boolean }
  | { kind: 'loading' }
  | { kind: 'failed' };

export function usePagesBrowse(on: boolean): { browse: PagesBrowse; retry: () => void } {
  const [browse, setBrowse] = useState<PagesBrowse>({ kind: 'loading' });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const ask = pageShareBridge()?.browse;
    if (!ask) { setBrowse({ kind: 'failed' }); return; }
    setBrowse({ kind: 'loading' });
    ask().then((a) => { if (live) setBrowse(a?.ok ? { kind: 'ready', pages: a.pages, offline: a.offline } : { kind: 'failed' }); })
      .catch(() => { if (live) setBrowse({ kind: 'failed' }); });
    return () => { live = false; };
  }, [on, turn]);
  return { browse, retry: useCallback(() => setTurn((n) => n + 1), []) };
}

// Add a page's "Browse the marketplace" asks for this tab before the marketplace screen exists.
let tabAsked = false;
export function askForPagesTab(): void { tabAsked = true; }
export function takePagesTabAsk(): boolean { const was = tabAsked; tabAsked = false; return was; }

export default function MarketplacePages({ browse, retry, query }: { browse: PagesBrowse; retry: () => void; query: string }) {
  const [open, setOpen] = useState<ListingView | null>(null);
  const [adding, setAdding] = useState<{ listingId: string; own?: boolean } | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  // The marketplace screen already says "You're offline" above this tab.
  const online = useNetworkOnline();
  const pages = browse.kind === 'ready' ? browse.pages : null;
  useScreenOpen('marketplace/pages/detail', () => { if (pages?.[0]) setOpen(pages[0]); }, undefined, !!pages?.length);

  if (browse.kind === 'loading') return <LoadingState what="pages" />;
  if (browse.kind === 'failed' && !online) return <EmptyState message="Pages show when you're back online." />;
  if (browse.kind === 'failed') return <ErrorState variant="inline" message="Couldn't load pages." onRetry={retry} />;
  if (!pages) return <EmptyState message="The marketplace has no list of pages yet." />;
  if (pages.length === 0) return <EmptyState message="No pages have been published yet." />;

  const q = query.trim().toLowerCase();
  const shown = q ? pages.filter((p) => `${p.name} ${p.description} ${p.owner}`.toLowerCase().includes(q)) : pages;
  return (
    <section>
      {added && <div className="mb-2"><Callout tone="info">Added {added}. It&apos;s in your Pages.</Callout></div>}
      {browse.offline && online && <p className="text-xs text-fg-dim px-1 mb-2">The marketplace couldn&apos;t be reached, so this is the last list saved on this computer.</p>}
      {shown.length === 0 ? <EmptyState message="No pages match your search." /> : (
        <MarketplaceGrid>
          {shown.map((p) => {
            // A SkillEntry-shaped adapter for the shared card, as the integrations rail does.
            const entry = { id: p.id, displayName: p.name, description: p.description, author: p.owner, category: 'pages', prompt: '', source: 'marketplace', type: 'plugin', visibility: 'published' } as unknown as SkillEntry;
            return <MarketplaceCard key={p.id} item={{ kind: 'skill', entry }} suppressCorner onOpen={() => setOpen(p)} />;
          })}
        </MarketplaceGrid>
      )}
      {open && (
        <ListingDetails screen="marketplace/pages/detail" onClose={() => setOpen(null)}
          facts={{
            name: open.name, description: open.description, icon: open.icon, installs: open.installs,
            can: open.connections.filter((c) => c.kind !== 'files'),
            needs: [...new Set(open.connections.map(signInName).filter((n): n is string => !!n))],
            author: open.owner, ...(open.forkedFrom ? { forkedFrom: open.forkedFrom } : {}),
            onInstall: () => setAdding({ listingId: open.id }),
            onCreateOwn: () => setAdding({ listingId: open.id, own: true }),
          }} />
      )}
      {adding && (
        <AddFlow start={adding} layer={3} onClose={() => setAdding(null)}
          // Done: the listing goes too, so the same page is not added twice by accident.
          onAdded={(name) => { setAdded(name); setOpen(null); }} onCreate={() => setAdding(null)}
          screens={{ menu: 'marketplace/pages/detail', paste: 'marketplace/pages/detail', confirm: 'marketplace/pages/detail' }} />
      )}
    </section>
  );
}
