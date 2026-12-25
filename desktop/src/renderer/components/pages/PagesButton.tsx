// Header buttons for Pages: PagesButton opens the page view (never removable);
// PinnedPageButtons opens a pinned page full width. The open one is lit and a second press
// returns to chat. Both use artifact hooks, so they need ArtifactProvider.
import { pagesOffered } from './pages-offered';
import { useArtifactSelector, useArtifactDispatch } from '../../state/ArtifactContext';
import { Tooltip } from '../ui';
import { INBOX_PAGE_ID, MAX_PINNED_PAGES } from '../../../shared/pages-types';
import { useInboxDot } from '../inbox/use-inbox';
import { PageGlyph, PagesIcon } from './page-icons';
import { usePages } from './use-pages';
import { useAutomationsWaiting } from '../automations/use-automations';
import { HEADER_ICON_BUTTON } from '../header/control-states';

export function PagesButton({ active = false }: { active?: boolean } = {}) {
  const dispatch = useArtifactDispatch();
  // Press again leaves the view. From a focused (pinned) page it is unlit and brings the panel
  // back. Narrow selector.
  const inView = useArtifactSelector((s) => s.pageViewOpen && !s.pageFocus);
  const toggle = () => dispatch({ type: inView ? 'PAGE_VIEW_CLOSED' : 'PAGE_VIEW_OPENED' });
  // An automation waiting for you dots this button, the way Settings' dot works, so it shows whether or not
  // Automations is pinned. Read before the early return (hook order).
  const waiting = useAutomationsWaiting().total > 0;
  if (!pagesOffered()) return null;
  return (
    <Tooltip text={active ? 'Back to chat' : 'Pages'} placement="bottom">
      <button
        type="button"
        className={`relative ${HEADER_ICON_BUTTON} ${active ? 'text-fg bg-inset' : ''}`}
        onClick={toggle}
        aria-label="Open pages"
        aria-pressed={active}
        data-guide-anchor="pages"
      >
        <PagesIcon />
        {waiting && <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-700" role="img" aria-label="An automation is waiting for you" data-pages-waiting />}
      </button>
    </Tooltip>
  );
}

export function PinnedPageButtons({ className = '' }: { className?: string } = {}) {
  const dispatch = useArtifactDispatch();
  // Selected before the early return (hook order).
  const focusedId = useArtifactSelector((s) => (s.pageViewOpen && s.pageFocus ? s.openPageId : null));
  const { pages } = usePages();
  const inboxWaits = useInboxDot();
  const pinned = pages.filter((p) => p.pinned).slice(0, MAX_PINNED_PAGES);
  if (pinned.length === 0 || !pagesOffered()) return null;
  return (
    <>
      {pinned.map((p) => {
        const active = p.id === focusedId;
        const waits = inboxWaits && p.id === INBOX_PAGE_ID;
        return (
          <Tooltip key={p.id} text={active ? 'Back to chat' : p.name} placement="bottom">
            <button
              type="button"
              className={`relative ${HEADER_ICON_BUTTON} ${active ? 'text-fg bg-inset' : ''} ${className}`}
              onClick={() => dispatch(active ? { type: 'PAGE_VIEW_CLOSED' } : { type: 'PAGE_OPENED', pageId: p.id, focus: true })}
              aria-label={`Open ${p.name}`}
              aria-pressed={active}
            >
              <PageGlyph icon={p.icon} customIcon={p.customIcon} />
              {waits && <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-700" role="img" aria-label="Something is waiting for you" data-inbox-waiting />}
            </button>
          </Tooltip>
        );
      })}
    </>
  );
}
