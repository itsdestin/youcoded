// Pages sharing, design stage: where each drawn design is mounted in the real screens. Every export returns
// null unless the workbench switch (`?pagesSharing=<design>:<state>`) names it, so the real app draws nothing.
// WHY small hooks into PagesView / PageHost / PageChatPane rather than a stand-in screen: the designs show
// up beside the real library, page list, band and chat, in the real themes.
import { useState } from 'react';
import { workbenchPagesSharing } from '../../../workbench-mode';
import { useScreenOpen } from '../../../shoot-mode';
import {
  ListingDetailsR2,
  type ListingR2,
} from './ShareDesignsR2';

// WHY literal names in useScreenOpen below: tests/shoot-screens.test.ts finds registrations by reading the source text.
const LIBRARY_SCREEN = 'pages/library/share';

/** Mounted inside the open Pages library: the dialogs that float over it. */
export function SharingLibraryLayer() {
  const s = workbenchPagesSharing();
  const [open, setOpen] = useState(false);
  useScreenOpen('pages/library/share', () => setOpen(true));
  if (!s || !open) return null;
  const close = () => setOpen(false);
  // Round 2 (2026-12-09): the revised designs, new ids so round 1's pictures stay valid.
  if (s.design.startsWith('r2-listing-')) return <ListingDetailsR2 variant={s.design.slice(-2) as ListingR2} open={s.state === 'open'} onClose={close} screen={LIBRARY_SCREEN} />;
  return null;
}
