// Pages sharing: DESIGN DRAWINGS, round 5 (2026-12-12): (1) saving a page as a file when GitHub is not connected, (2) a newer file of a
// page you already have. Workbench pictures only.
//
// WHY this file exists: both were found in the real two-copy proof run. Without GitHub the Share popup dead-ends on a red notice although
// saving a file needs no GitHub; and a newer FILE of a page you added gets no update choices (pages from a link or the marketplace do).
// These are the options the owner will choose between.
// WHY they cannot reach the real app: nothing here is imported by a real screen. The host at the bottom is mounted only by the photo-only
// build (index.tsx), each drawing opens only by a screen name from the workbench list (dev/workbench/screens/pages.ts, "r5-" names), and
// it reaches a real screen only through a slot (share-drawing-tray.ts) that is always empty outside that build.
// WHY only shared parts: Dialog, SettingRow, SectionLabel, CARD_LEVEL_1, Callout, Button, OneJobCard and OneJobText, used the way the
// Share popup (who can get this), the sync panel's red "Connect GitHub…" box and the approved "Update <name>" popup use them.
// Sample words only; nothing calls a backend.
import React, { useEffect, useState } from 'react';
import { Button, CARD_LEVEL_1, Callout, Dialog, OneJobCard, OneJobText, SectionLabel, SettingRow } from '../../ui';
import { useScreenOpen, ScreenMark } from '../../../shoot-mode';
import { setDrawnSlot } from './share-drawing-tray';

// The same three line drawings the Share popup and Page settings rows use (ShareDesignsR2.tsx keeps its own private copy).
const G_STORE = 'M4 9l1-5h14l1 5M4 9v10h16V9M4 9h16';
const G_LINK = 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1';
const G_SAVE = 'M12 4v12M7 11l5 5 5-5M5 20h14';
const glyph = (d: string) => (
  <svg className="w-5 h-5 text-fg-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
/** The large icon tile of the Add a page rows, which the "Who can get this?" rows use too. */
const Tile = ({ d }: { d: string }) => (
  <span className="inline-flex w-9 h-9 rounded-md bg-inset border border-edge-dim items-center justify-center">{glyph(d)}</span>
);
const noop = () => {};
const FILE_WORDS = 'Send it yourself. It won’t update itself.';

// ── 1. Saving a file when GitHub is not connected ─────────────────────────────────────────────────────────────
/** Step 2 of the Share popup, "Who can get this?", with what each option adds. Same title, step line, back arrow and the two large rows
 *  as the built popup (PublishPopupR2). `fileRow`: a third large row, Save as a file. `notice`: the red box above the rows. */
function WhoStep({ screen, fileRow, notice, onClose }: { screen: string; fileRow?: boolean; notice?: boolean; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Share Money" subtitle="Step 2 of 3" onBack={noop}>
      <div className="flex flex-col gap-2">
        {notice && (
          // WHY the sync panel's own red box: it already says "GitHub is not connected" with the buttons inside the box, Connect GitHub…
          // outlined first and the one filled action last (SyncPanel errorActions).
          <Callout tone="danger" actions={<><Button variant="secondary" size="sm">Connect GitHub…</Button><Button size="sm">Try again</Button></>}>
            GitHub is not connected, or its sign-in expired.
          </Callout>
        )}
        <SettingRow variant="nav" icon={<Tile d={G_STORE} />} title="Everyone, in the marketplace" description="Anyone can find and add it" onClick={noop} />
        <SettingRow variant="nav" icon={<Tile d={G_LINK} />} title="Only people I send it to" description={fileRow ? 'A private link' : 'A private link, or a file'} onClick={noop} />
        {fileRow && <SettingRow variant="nav" icon={<Tile d={G_SAVE} />} title="Save as a file" description={FILE_WORDS} onClick={noop} />}
      </div>
    </Dialog>
  );
}

/** The step the private choice leads to when GitHub is not connected: the red box with Connect GitHub…, and Save as a file under it. */
function NoGithubResult({ screen, onClose }: { screen: string; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Share Money" subtitle="Step 3 of 3" onBack={noop}>
      <div className="flex flex-col gap-4">
        <Callout tone="danger" actions={<Button size="sm">Connect GitHub…</Button>}>
          A private link needs GitHub, and it is not connected.
        </Callout>
        <section>
          <SectionLabel className="mb-2">Or send it yourself</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}>
            <SettingRow variant="item" title="Save as a file" description="A file won’t update itself. Send a new one after changes."
              control={<Button variant="secondary" size="sm">Save</Button>} />
          </div>
        </section>
      </div>
    </Dialog>
  );
}

/** Page settings for a page never shared (a shorter second line than the popup's, which the narrow settings window cut off): the Sharing card keeps its "Not shared" row and gains Save as a file under it. */
function SettingsSharing({ screen }: { screen: string }) {
  return (
    <section className="flex flex-col gap-2" data-share-settings="r5-none">
      <ScreenMark name={screen} />
      <SectionLabel>Sharing</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
        <SettingRow variant="nav" icon={<Tile d={G_LINK} />} title="Not shared" description="Only on this computer" onClick={noop} />
        <SettingRow variant="nav" icon={<Tile d={G_SAVE} />} title="Save as a file" description="You send it yourself" onClick={noop} />
      </div>
    </section>
  );
}

// ── 2. A newer file of a page you already have ───────────────────────────────────────────────────────────────
/** The approved "Update <name>" popup (UpdateBannerR2's review dialog: one card, its buttons stacked), reached from the file instead of
 *  from the banner. `choices` says which of the buttons this design offers. */
function FileUpdate({ screen, choices, onClose }: { screen: string; choices: 'three' | 'two'; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Update Money">
      <div className="flex flex-col gap-3">
        <OneJobCard actions={choices === 'three' ? <>
          <Button>Update and keep my changes</Button>
          <Button variant="secondary">Replace with the new one</Button>
          <Button variant="secondary">Keep mine</Button>
          <Button variant="secondary">Add as a second copy</Button>
        </> : <>
          <Button>Add as a second copy</Button>
          <Button variant="secondary">Replace with the new one</Button>
        </>}>
          <OneJobText>This file is a newer version of the Money you already have. You changed your copy since you added it.</OneJobText>
        </OneJobCard>
      </div>
    </Dialog>
  );
}

// ── The host: opens a drawing by screen name, in the photo-only build only (index.tsx) ──────────────────────────
type Make = (name: string, close: () => void) => React.ReactNode;
type View = { kind: 'popup'; name: string; node: Make } | { kind: 'settings'; name: string };
export default function ShareDesignsR5() {
  const [shown, setShown] = useState<View | null>(null);
  const popup = (name: string, node: Make): View => ({ kind: 'popup', name, node });
  // WHY one literal line per name: the screen-list test finds registrations by reading these strings.
  useScreenOpen('pages/page/page-money/r5-nogh-a', () => setShown(popup('pages/page/page-money/r5-nogh-a', (n, c) => <WhoStep screen={n} fileRow onClose={c} />)));
  useScreenOpen('pages/page/page-money/r5-nogh-a-phone', () => setShown(popup('pages/page/page-money/r5-nogh-a-phone', (n, c) => <WhoStep screen={n} fileRow onClose={c} />)));
  useScreenOpen('pages/page/page-money/r5-nogh-b', () => setShown(popup('pages/page/page-money/r5-nogh-b', (n, c) => <NoGithubResult screen={n} onClose={c} />)));
  useScreenOpen('pages/page/page-money/r5-nogh-b-phone', () => setShown(popup('pages/page/page-money/r5-nogh-b-phone', (n, c) => <NoGithubResult screen={n} onClose={c} />)));
  useScreenOpen('pages/page/page-money/r5-nogh-c', () => setShown(popup('pages/page/page-money/r5-nogh-c', (n, c) => <WhoStep screen={n} fileRow notice onClose={c} />)));
  useScreenOpen('pages/page/page-money/r5-nogh-c-phone', () => setShown(popup('pages/page/page-money/r5-nogh-c-phone', (n, c) => <WhoStep screen={n} fileRow notice onClose={c} />)));
  useScreenOpen('pages/library/settings/r5-nogh-settings', () => setShown({ kind: 'settings', name: 'pages/library/settings/r5-nogh-settings' }));
  useScreenOpen('pages/library/settings/r5-nogh-settings-phone', () => setShown({ kind: 'settings', name: 'pages/library/settings/r5-nogh-settings-phone' }));
  useScreenOpen('pages/library/r5-file-b', () => setShown(popup('pages/library/r5-file-b', (n, c) => <FileUpdate screen={n} choices="three" onClose={c} />)));
  useScreenOpen('pages/library/r5-file-b-phone', () => setShown(popup('pages/library/r5-file-b-phone', (n, c) => <FileUpdate screen={n} choices="three" onClose={c} />)));
  useScreenOpen('pages/library/r5-file-c', () => setShown(popup('pages/library/r5-file-c', (n, c) => <FileUpdate screen={n} choices="two" onClose={c} />)));
  useScreenOpen('pages/library/r5-file-c-phone', () => setShown(popup('pages/library/r5-file-c-phone', (n, c) => <FileUpdate screen={n} choices="two" onClose={c} />)));

  const name = shown?.name ?? null;
  const kind = shown?.kind ?? null;
  // WHY the popup goes into the app's own tree (the 'app' slot in App.tsx): only there is it inside the close-key stack, so Escape closes
  // exactly the popup, as shoot's Escape check measures. No Escape handler of its own: the Dialog closes itself through that stack.
  useEffect(() => {
    if (!shown || shown.kind !== 'popup') return undefined;
    setDrawnSlot('app', shown.node(shown.name, () => setShown(null)));
    return () => setDrawnSlot('app', null);
  }, [name, kind]); // eslint-disable-line react-hooks/exhaustive-deps -- `shown` is fully described by name and kind
  // The Sharing card in Page settings: a slot of the real settings window that takes the place of its own Sharing section.
  useEffect(() => {
    if (!shown || shown.kind !== 'settings') return undefined;
    setDrawnSlot('page-sharing', <SettingsSharing screen={shown.name} />);
    return () => setDrawnSlot('page-sharing', null);
  }, [name, kind]); // eslint-disable-line react-hooks/exhaustive-deps -- as above
  return null;
}
