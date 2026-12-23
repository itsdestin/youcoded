// The one shell for every Marketplace detail page: the shared popup, a top card about the item,
// then labelled cards. Two columns (reading left, short facts right), one at phone width.
import { UPDATE_FIRST_MESSAGE } from '../../../shared/update-available';
import { NO_INTERNET_MESSAGE } from '../../../shared/no-internet';
import React from 'react';
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, SectionLabel } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { ChipRow } from './FactChips';

export type DetailSection = {
  id: string;
  /** Sentence case. Empty only for a card that is a picture of the item. */
  label: string;
  node: React.ReactNode;
  /** Short facts: the right-hand column. */
  side?: boolean;
  /** With `balanceColumns`: this card, not the column's last one, takes the spare height (a preview scales to fill it). */
  grow?: boolean;
};

/** Inside the narrow column buttons stack full width. */
const NarrowColumn = React.createContext(false);

/** `iconLayout="row"`: buttons sit on the text's line, right-aligned. */
const InlineActions = React.createContext(false);

/** A labelled group: the small label, then one first-level card holding it. */
function LabelledCard({ section, grow = false }: { section: DetailSection; grow?: boolean }) {
  return (
    <section data-detail-section={section.id} className={grow ? 'flex flex-col flex-1' : undefined}>
      {section.label && <SectionLabel className="mb-2">{section.label}</SectionLabel>}
      <div className={`${CARD_LEVEL_1} p-3${grow ? ' flex flex-col flex-1' : ''}`}>{section.node}</div>
    </section>
  );
}

export function DetailPage({
  title, screen, onClose, identity, sections, hero, identitySide = false, balanceColumns = false, sideFirst = false, layer,
}: {
  title: string;
  /** Photo-only: the shoot screen name. */
  screen?: string;
  onClose(): void;
  identity: React.ReactNode;
  sections: DetailSection[];
  /** Full width above everything (a theme's preview). */
  hero?: React.ReactNode;
  /** Top card at the head of the right column instead. */
  identitySide?: boolean;
  /** Two columns end at the same height: the last card in each grows to fill (Destin, round 3: no blank block under the
   *  shorter column). Opt-in so the real marketplace pages keep their layout. */
  balanceColumns?: boolean;
  /** Wide popup: the narrow facts column goes on the LEFT and the reading on the right (Destin, round 5: "put the name/primary card on the
   *  lefthand side"). Widths unchanged; one column at phone width as always. */
  sideFirst?: boolean;
  /** WHY: a detail page opened from inside another popup (a listing opened from Page settings) must draw above it. */
  layer?: 2 | 3;
}) {
  const narrow = useNarrowViewport();
  const main = sections.filter((s) => !s.side);
  const side = sections.filter((s) => s.side);
  const sideItems = [
    ...(identitySide ? [<NarrowColumn.Provider key="identity" value>{identity}</NarrowColumn.Provider>] : []),
    ...side.map((s) => <LabelledCard key={s.id} section={s} />),
  ];
  const mainItems = main.map((s, i) => <LabelledCard key={s.id} section={s} grow={balanceColumns && (main.some((m) => m.grow) ? !!s.grow : i === main.length - 1)} />);
  if (balanceColumns) {
    // The side column's last card is the last of the side sections (the identity, when beside, comes first).
    const last = side.length - 1;
    side.forEach((s, i) => { sideItems[sideItems.length - side.length + i] = <LabelledCard key={s.id} section={s} grow={i === last} />; });
  }

  let body: React.ReactNode;
  if (narrow) {
    // Phone: one column.
    body = <>{identitySide && identity}{mainItems}{side.map((s) => <LabelledCard key={s.id} section={s} />)}</>;
  } else if (sideItems.length === 0 || mainItems.length === 0) {
    // Nothing for a side column.
    body = <>{identitySide && identity}{mainItems}{side.map((s) => <LabelledCard key={s.id} section={s} />)}</>;
  } else {
    body = (
      // WHY a 2:1 grid and not a fixed side width: the guide keeps exact sizes in the
      // shared pieces, and a ratio reflows with the window instead of needing a number.
      <div className={`grid grid-cols-3 gap-4 ${balanceColumns ? 'items-stretch' : 'items-start'}`}>
        {/* WHY order classes, not a second layout: the same two columns, only the narrow one first (sideFirst). */}
        <div className={`col-span-2 min-w-0 ${sideFirst ? 'order-2' : ''} ${balanceColumns ? 'flex flex-col gap-4' : 'space-y-4'}`}>{mainItems}</div>
        <div className={`col-span-1 min-w-0 ${sideFirst ? 'order-1' : ''} ${balanceColumns ? 'flex flex-col gap-4' : 'space-y-4'}`}>{sideItems}</div>
      </div>
    );
  }

  return (
    // `wide` is the only shared width with room for a facts column.
    <Dialog open onClose={onClose} title={title} size="wide" screen={screen} layer={layer}>
      {hero}
      {!identitySide && identity}
      {body}
    </Dialog>
  );
}

/**
 * The top card: name and status pill, quick actions top right, chips, description, then
 * notices and buttons, all inside. No label above it: it could only repeat the title.
 */
export function DetailIdentity({
  icon, name, status, quickActions, chips, description, children, actions,
  iconLayout = 'top', quickActionsOnTitle = false,
}: {
  icon?: React.ReactNode;
  name: React.ReactNode;
  status?: React.ReactNode;
  quickActions?: React.ReactNode;
  chips?: React.ReactNode;
  description?: React.ReactNode;
  children?: React.ReactNode;
  /** <DetailActions> */
  actions?: React.ReactNode;
  /** `row`: icon | name + description | buttons on one centre line. `top`: icon beside the name. */
  iconLayout?: 'top' | 'row';
  /** Keep quick actions on the name's line in the narrow column while they fit; the name wraps between words. */
  quickActionsOnTitle?: boolean;
}) {
  const phone = useNarrowViewport();
  const inColumn = React.useContext(NarrowColumn);
  // In the narrow column quick actions move beside the chips, or the name breaks mid-word.
  const actionsBelow = inColumn && !quickActionsOnTitle;
  const row = iconLayout === 'row' && !phone;
  const nameLine = (
    // shoot checks the name and pill share a centre line.
    <div className="flex items-center gap-2 min-w-0 flex-wrap" data-centres-agree="name and status">
      <div className={`text-lg font-semibold text-fg leading-tight min-w-0 ${quickActionsOnTitle ? 'break-normal' : 'break-words'}`}>{name}</div>
      {status}
    </div>
  );
  const chipRow = (chips || (actionsBelow && quickActions)) && (
    <div className="-mt-1 flex items-center gap-2 min-w-0">
      <ChipRow>{chips}</ChipRow>
      {actionsBelow && quickActions && <div className="shrink-0 flex items-center gap-1 -mr-1">{quickActions}</div>}
    </div>
  );
  const quick = !actionsBelow && quickActions && <div className="shrink-0 flex items-center gap-1 -mt-1 -mr-1">{quickActions}</div>;
  const desc = description && <p className="text-sm text-fg-2">{description}</p>;

  if (row) {
    return (
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`} data-detail-identity>
        <div className="flex items-center gap-3">
          {icon}
          <div className="min-w-0 flex-1 space-y-0.5">{nameLine}{desc}</div>
          <InlineActions.Provider value>{actions}</InlineActions.Provider>
          {quick}
        </div>
        {chipRow}
        {children}
      </div>
    );
  }
  return (
    <div className={`${CARD_LEVEL_1} p-4 space-y-3`} data-detail-identity>
      {/* On the name's line, the icons drop under it when the longest word leaves them no room, rather than over it. */}
      <div className={`flex gap-3 items-start ${quickActionsOnTitle ? 'flex-wrap' : ''}`}>
        {icon}
        <div className={`${quickActionsOnTitle ? 'min-w-min' : 'min-w-0'} flex-1 space-y-1`}>{nameLine}</div>
        {quick}
      </div>
      {chipRow}
      {desc}
      {children}
      {actions}
    </div>
  );
}

/**
 * One button is full width; two hug the right, filled on the right (stacked at phone width,
 * filled on top). Pass children less important first, the main action LAST.
 */
export function DetailActions({ children }: { children: React.ReactNode }) {
  // Both hooks always run.
  const phone = useNarrowViewport();
  const inColumn = React.useContext(NarrowColumn);
  const inline = React.useContext(InlineActions);
  const narrow = phone || inColumn;
  const items = React.Children.toArray(children).filter(Boolean);
  if (items.length === 0) return null;
  const stacked = !inline && (narrow || items.length === 1);
  return (
    <div data-detail-actions className={stacked ? 'flex flex-col-reverse gap-2' : `flex items-center justify-end gap-2${inline ? ' shrink-0' : ''}`}>
      {stacked
        ? items.map((child, i) => <div key={i} className="flex flex-col">{child}</div>)
        : items}
    </div>
  );
}

/**
 * A failed install, inside the item's card, shared by all three detail pages: one short
 * sentence, "Try again", the operation's own words under Details.
 */
export function InstallFailed({ name, message, onRetry }: { name: string; message: string; onRetry(): void }) {
  // Offline, or "update first", is the whole reason, so it is said up front rather than folded under Details.
  const upFront = message === NO_INTERNET_MESSAGE || message === UPDATE_FIRST_MESSAGE;
  return (
    <div className="space-y-2">
      <Callout tone="danger" details={upFront ? undefined : message} actions={<Button size="sm" onClick={onRetry}>Try again</Button>}>
        {name} couldn&rsquo;t be installed.{upFront ? ` ${message}` : ''}
      </Callout>
    </div>
  );
}

/** The in-app red confirm (ConnectionsSection.tsx), in place of the page's buttons. */
export function RemoveConfirm({ message, label, onCancel, onConfirm }: { message: string; label: string; onCancel(): void; onConfirm(): void }) {
  return (
    <div className={`${CARD_LEVEL_2} space-y-2 rounded-lg p-3`}>
      <p className="text-2xs text-fg-dim leading-relaxed">{message}</p>
      <div className="flex gap-2">
        <Button variant="secondary" onClick={onCancel} className="flex-1">Cancel</Button>
        <Button variant="danger" onClick={onConfirm} className="flex-1">{label}</Button>
      </div>
    </div>
  );
}
