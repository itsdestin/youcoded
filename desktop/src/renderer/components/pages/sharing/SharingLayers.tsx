// Pages sharing, design stage: where each drawn design is mounted in the real screens. Every export returns
// null unless the workbench switch (`?pagesSharing=<design>:<state>`) names it, so the real app draws nothing.
// WHY small hooks into PagesView / PageHost / PageChatPane rather than a stand-in screen: the designs show
// up beside the real library, page list, band and chat, in the real themes.
import React, { useState } from 'react';
import { workbenchPagesSharing } from '../../../workbench-mode';
import { useScreenOpen } from '../../../shoot-mode';
import { Pill } from '../../ui';
import {
  InstallAsk, InstallInline, InstallPaste, InstallTakeover, ListingDetails, PublishChatCards, PublishPopup, PublishSidePanel,
  ShareBandButton, UpdateBanner, UpdatePopup, UpdateSidebarCard, type ListingVariant, type PublishStep,
} from './ShareDesigns';
import {
  AddButtonMenu, AddConfirm, AddPaste, AddPopupD1, ListingDetailsR2, PublishPopupR2, UpdateBannerR2, UpdateRailDot,
  type AddStep, type ListingR2, type PublishR2State, type UpdateR2State,
} from './ShareDesignsR2';
import { Button } from '../../ui';

// WHY literal names in useScreenOpen below: tests/shoot-screens.test.ts finds registrations by reading the source text.
const LIBRARY_SCREEN = 'pages/library/share';
const PAGE_SCREEN = 'pages/page/page-money/share';
const r2Step = (state: string): PublishR2State => (state === 'who' || state === 'done-public' || state === 'done-private' ? state : 'summary');
const step = (state: string): PublishStep => (state === 'where' || state === 'done' ? state : 'summary');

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
  if (s.design.startsWith('listing-')) return <ListingDetails variant={s.design.slice(-1) as ListingVariant} onClose={close} screen={LIBRARY_SCREEN} />;
  if (s.design === 'install-a') return s.state === 'ask' ? <InstallAsk onClose={close} screen={LIBRARY_SCREEN} /> : <InstallPaste onClose={close} screen={LIBRARY_SCREEN} />;
  if (s.design === 'install-b') return <InstallAsk onClose={close} screen={LIBRARY_SCREEN} />;
  if (s.design === 'update-b') return <UpdatePopup changed={s.state === 'changed'} onClose={close} screen={LIBRARY_SCREEN} />;
  return null;
}

/** Install design B: the paste box at the top of the library. */
export function SharingLibraryInline() {
  const s = workbenchPagesSharing();
  return s?.design === 'install-b' ? <InstallInline /> : null;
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

/** Update design B: the pill on the Money card. */
export function SharingUpdatePill({ pageId }: { pageId: string }) {
  const s = workbenchPagesSharing();
  return s?.design === 'update-b' && pageId === 'page-money' ? <Pill tone="info" dot>Update available</Pill> : null;
}

/** Mounted over the open page's body: popup, side panel, banner and takeover designs. */
export function SharingPageLayer() {
  const s = workbenchPagesSharing();
  const [dlg, setDlg] = useState(false);
  useScreenOpen('pages/page/page-money/share', () => setDlg(true));
  const [panel, setPanel] = useState(true);
  // The Update review popup opens by a click on "Review update" or, for its picture, by this screen name.
  const [upd, setUpd] = useState(false);
  useScreenOpen('pages/page/page-money/update-review', () => setUpd(true));
  if (!s) return null;
  if (s.design === 'r2-publish') return dlg ? <PublishPopupR2 state={r2Step(s.state)} onClose={() => setDlg(false)} screen={PAGE_SCREEN} /> : null;
  if (s.design === 'r2-update') return <UpdateBannerR2 state={s.state as UpdateR2State} reviewOpen={upd} onReview={setUpd} />;
  if (s.design === 'publish-a') return dlg ? <PublishPopup initial={step(s.state)} onClose={() => setDlg(false)} screen={PAGE_SCREEN} /> : null;
  if (s.design === 'publish-c') return panel ? <PublishSidePanel initial={step(s.state)} onClose={() => setPanel(false)} /> : null;
  if (s.design === 'update-a') return <UpdateBanner changed={s.state === 'changed'} />;
  if (s.design === 'install-c') return <InstallTakeover />;
  return null;
}

/** The room the page gives up for a banner (update design A), in px. */
export function sharingPageInset(): number {
  const s = workbenchPagesSharing();
  // WHY wider on a phone: the notice's words and buttons wrap onto more lines there.
  const phone = typeof window !== 'undefined' && window.innerWidth < 640;
  if (s?.design === 'r2-update') return s.state === 'dot' ? 0 : phone ? 84 : 52;
  return s?.design === 'update-a' ? (s.state === 'changed' ? (phone ? 150 : 92) : (phone ? 100 : 64)) : 0;
}

export function SharingBandButton() {
  const s = workbenchPagesSharing();
  return s?.design === 'publish-a' || s?.design === 'publish-c' || s?.design === 'r2-publish' ? <ShareBandButton /> : null;
}

/** Publish design B: the cards that sit above the chat's message box. */
export function SharingChatTray() {
  const s = workbenchPagesSharing();
  return s?.design === 'publish-b' ? <PublishChatCards initial={step(s.state)} /> : null;
}

/** Update design C: the card at the foot of the Pages list. */
export function SharingSidebarCard() {
  const s = workbenchPagesSharing();
  return s?.design === 'update-c' ? <UpdateSidebarCard changed={s.state === 'changed'} /> : null;
}
