// Pages sharing, design stage: where each drawn design is mounted in the real screens. Every export returns
// null unless the workbench switch (`?pagesSharing=<design>:<state>`) names it, so the real app draws nothing.
// WHY small hooks into PagesView / PageHost / PageChatPane rather than a stand-in screen: the designs show
// up beside the real library, page list, band and chat, in the real themes.
import React, { useState } from 'react';
import { workbenchPagesSharing } from '../../../workbench-mode';
import { useScreenOpen } from '../../../shoot-mode';
import {
  AddButtonMenu, AddConfirm, AddPaste, AddPopupD1, ListingDetailsR2, UpdateBannerR2, UpdateRailDot,
  type AddStep, type ListingR2, type UpdateR2State,
} from './ShareDesignsR2';
import { ShareFlow } from './PageSharing';
import { Button } from '../../ui';

// WHY literal names in useScreenOpen below: tests/shoot-screens.test.ts finds registrations by reading the source text.
const LIBRARY_SCREEN = 'pages/library/share';
const PAGE_SCREEN = 'pages/page/page-money/share';

/** Mounted inside the open Pages library: the dialogs that float over it. */
export function SharingLibraryLayer() {
  const s = workbenchPagesSharing();
  const [open, setOpen] = useState(false);
  useScreenOpen('pages/library/share', () => setOpen(true));
  if (!s || !open) return null;
  const close = () => setOpen(false);
  // Round 2 (2026-12-09): the revised designs, new ids so round 1's pictures stay valid.
  if (s.design.startsWith('r2-listing-')) return <ListingDetailsR2 variant={s.design.slice(-2) as ListingR2} open={s.state === 'open'} onClose={close} screen={LIBRARY_SCREEN} />;
  if (s.design === 'r2-add') {
    if (s.state === 'd1') return <AddPopupD1 step="menu" onClose={close} screen={LIBRARY_SCREEN} />;
    if (s.state === 'paste') return <AddPaste onClose={close} screen={LIBRARY_SCREEN} />;
    if (s.state === 'confirm') return <AddConfirm onClose={close} screen={LIBRARY_SCREEN} />;
    return null;
  }
  return null;
}

/** Add a page (round 2): the button in Manage pages. Draws the real "Make a page" button unless the switch names an Add design. */
export function SharingAddButton({ fallback, onMake }: { fallback: React.ReactNode; onMake?: () => void }) {
  const s = workbenchPagesSharing();
  if (s?.design !== 'r2-add') return <>{fallback}</>;
  return s.state === 'd2' ? <AddButtonMenu open={false} /> : <Button variant="primary" size="sm" onClick={onMake} className="shrink-0">Add a page</Button>;
}

/** Round 3: the side list's own button. In an r2 design it reads "Add a page" and opens the same popup as the Manage pages
 *  button (Destin: both buttons must say and do the same thing); otherwise the caller's real "Create a page" button.
 *  WHY a hook with the real button passed in: the workbench switch is the only thing that changes it, so the real app is untouched. */
export function SharingRailAddButton({ fallback, glyph }: { fallback: React.ReactElement<{ onClick?: () => void; children?: React.ReactNode }>; glyph: React.ReactNode }) {
  const s = workbenchPagesSharing();
  const [open, setOpen] = useState(false);
  if (!s || !s.design.startsWith('r2-')) return <>{fallback}</>;
  // WHY cloneElement: the real button's own look (shape, width) is kept, only its words and click change.
  return (
    <>
      {React.cloneElement(fallback, { onClick: () => setOpen(true), children: <>{glyph}Add a page</> })}
      {open && <AddPopupD1 step="menu" onClose={() => setOpen(false)} screen={LIBRARY_SCREEN} />}
    </>
  );
}

/** Update, round 2: the dot on the page's row in the side list. */
export function SharingRailDot({ pageId }: { pageId: string }) {
  const s = workbenchPagesSharing();
  return s?.design === 'r2-update' && s.state === 'dot' && pageId === 'page-money' ? <UpdateRailDot /> : null;
}

/** Mounted over the open page's body: popup, side panel, banner and takeover designs. */
export function SharingPageLayer() {
  const s = workbenchPagesSharing();
  const [dlg, setDlg] = useState(false);
  useScreenOpen('pages/page/page-money/share', () => setDlg(true));
  // The Update review popup opens by a click on "Review update" or, for its picture, by this screen name.
  const [upd, setUpd] = useState(false);
  useScreenOpen('pages/page/page-money/update-review', () => setUpd(true));
  if (!s) return null;
  // WHY the real flow (task 17 slice 3): its pictures are taken by pressing through it against the workbench's fake sharing channels.
  if (s.design === 'r2-publish') return dlg ? <ShareFlow pageId="page-money" name="Money" screen={PAGE_SCREEN} onClose={() => setDlg(false)} /> : null;
  if (s.design === 'r2-update') return <UpdateBannerR2 state={s.state as UpdateR2State} reviewOpen={upd} onReview={setUpd} />;
  return null;
}

/** The room the page gives up for a banner (update design A), in px. */
export function sharingPageInset(): number {
  const s = workbenchPagesSharing();
  // WHY wider on a phone: the notice's words and buttons wrap onto more lines there.
  const phone = typeof window !== 'undefined' && window.innerWidth < 640;
  if (s?.design === 'r2-update') return s.state === 'dot' ? 0 : phone ? 84 : 52;
  return 0;
}

/** The Share button in the page's band beside its settings cog (the one drawing round 2 kept). */
function ShareBandButton({ onClick }: { onClick?: () => void }) {
  return <Button size="sm" variant="secondary" className="shrink-0" data-share-start onClick={onClick} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>Share</Button>;
}

export function SharingBandButton() {
  const s = workbenchPagesSharing();
  return s?.design === 'r2-publish' ? <ShareBandButton /> : null;
}
