// The one shell for every Marketplace detail page: the shared popup, a top card about the item,
// then labelled cards. Two columns (reading left, short facts right), one at phone width.
import React from 'react';
import { Button, Callout, CARD_LEVEL_1, Dialog, SectionLabel } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { ChipRow } from './FactChips';

export type DetailSection = {
  id: string;
  /** Sentence case. Empty only for a card that is a picture of the item. */
  label: string;
  node: React.ReactNode;
  /** Short facts: the right-hand column. */
  side?: boolean;
};

/** Inside the narrow column buttons stack full width. */
const NarrowColumn = React.createContext(false);

/** `iconLayout="row"`: buttons sit on the text's line, right-aligned. */
const InlineActions = React.createContext(false);

function LabelledCard({ section }: { section: DetailSection }) {
  return (
    <section data-detail-section={section.id}>
      {section.label && <SectionLabel className="mb-2">{section.label}</SectionLabel>}
      <div className={`${CARD_LEVEL_1} p-3`}>{section.node}</div>
    </section>
  );
}

export function DetailPage({
  title, screen, onClose, identity, sections, hero, identitySide = false,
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
}) {
  const narrow = useNarrowViewport();
  const main = sections.filter((s) => !s.side);
  const side = sections.filter((s) => s.side);
  const sideItems = [
    ...(identitySide ? [<NarrowColumn.Provider key="identity" value>{identity}</NarrowColumn.Provider>] : []),
    ...side.map((s) => <LabelledCard key={s.id} section={s} />),
  ];
  const mainItems = main.map((s) => <LabelledCard key={s.id} section={s} />);

  let body: React.ReactNode;
  if (narrow) {
    // Phone: one column.
    body = <>{identitySide && identity}{mainItems}{side.map((s) => <LabelledCard key={s.id} section={s} />)}</>;
  } else if (sideItems.length === 0 || mainItems.length === 0) {
    // Nothing for a side column.
    body = <>{identitySide && identity}{mainItems}{side.map((s) => <LabelledCard key={s.id} section={s} />)}</>;
  } else {
    body = (
      <div className="grid grid-cols-3 gap-4 items-start">
        <div className="col-span-2 space-y-4 min-w-0">{mainItems}</div>
        <div className="col-span-1 space-y-4 min-w-0">{sideItems}</div>
      </div>
    );
  }

  return (
    // `wide` is the only shared width with room for a facts column.
    <Dialog open onClose={onClose} title={title} size="wide" screen={screen}>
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
  /** Keep quick actions on the name's line in the narrow column; the name wraps between words. */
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
      <div className="flex gap-3 items-start">
        {icon}
        <div className="min-w-0 flex-1 space-y-1">{nameLine}</div>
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
  return (
    <div className="space-y-2">
      <Callout tone="danger" details={message} actions={<Button size="sm" onClick={onRetry}>Try again</Button>}>
        {name} couldn&rsquo;t be installed.
      </Callout>
    </div>
  );
}
