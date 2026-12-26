/**
 * @name Button rows
 * @kind surface template
 * @job Where the buttons go: one, two or three, beside their words or stacked, deleting, costing money.
 * @picture template/button-rows
 * @instead Words wrapped early to make room for a button, a button centered beside tall words, a filled button alone at the bottom left, or two outlined buttons with no main one
 * @surfaces chat/rename-session, projects/remove, chat/model-picker/fast-mode, settings/sync
 * @dont dont/button-rows
 * @question Is this a component or a surface template?
 * @question Where does the Marketplace’s Featured banner put View details? (marketplace#featured-whole-banner, marketplace#featured-title-line, marketplace#featured-side-card, marketplace#featured-three-cards)
 */
import type { ReactNode } from 'react';
import { Button } from '../../../components/ui';

/** Words and buttons in one box: one line when all of it fits. Else the buttons go under the words: across a narrow
 *  box, at the right of a wide one. The box's own width decides, not the window's. */
function WordsAndButtons({ words, children }: { words: string; children: ReactNode }) {
  return (
    <div className="@container">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="w-max min-w-0 grow-9999 text-xs text-fg-2 leading-relaxed">{words}</p>
        <div className="flex flex-wrap-reverse justify-end grow gap-2 *:grow @md:*:grow-0" data-parts-agree="buttons beside words">{children}</div>
      </div>
    </div>
  );
}

export function OneButton({ onAction }: { onAction: () => void }) {
  return (
    <WordsAndButtons words="Sync is off for this project.">
      <Button onClick={onAction}>Enable sync</Button>
    </WordsAndButtons>
  );
}

export function TwoButtons({ onMain, onOther }: { onMain: () => void; onOther: () => void }) {
  return (
    <WordsAndButtons words="YouCoded 1.4 is ready to install.">
      <Button variant="secondary" onClick={onOther}>Not now</Button>
      <Button onClick={onMain}>Install update</Button>
    </WordsAndButtons>
  );
}

export function RedConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  return (
    <WordsAndButtons words="“For school” will be deleted. The plugins in it stay installed.">
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      <Button variant="danger" onClick={onConfirm}>Delete list</Button>
    </WordsAndButtons>
  );
}

/** The bottom line of an edit page: delete at the far left, balanced by Cancel and Save. */
export function ThreeButtons({ onSave, onCancel, onDelete }: { onSave: () => void; onCancel: () => void; onDelete: () => void }) {
  return (
    <div className="flex flex-col-reverse sm:flex-row gap-2" data-parts-agree="three buttons">
      <Button variant="danger-outline" className="sm:mr-auto" onClick={onDelete}>Delete chip</Button>
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      <Button onClick={onSave}>Save</Button>
    </div>
  );
}

/** Something extra under a group. */
export function FollowUpButton({ onAction }: { onAction: () => void }) {
  return <Button variant="secondary" className="w-full" onClick={onAction}>Back up all now</Button>;
}

/** Two buttons in a narrow popup or column, at every window size. */
export function StackedButtons({ onMain, onOther }: { onMain: () => void; onOther: () => void }) {
  return (
    <div className="flex flex-col gap-2" data-parts-agree="stacked buttons">
      <Button onClick={onMain}>Save</Button>
      <Button variant="secondary" onClick={onOther}>Cancel</Button>
    </div>
  );
}

export function StackedRedConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="flex flex-col gap-2" data-parts-agree="stacked red confirm">
      <Button variant="danger" onClick={onConfirm}>Remove project</Button>
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
    </div>
  );
}

/** Pressing the main button costs money. */
export function StackedCostsMoney({ onAccept, onCancel }: { onAccept: () => void; onCancel: () => void }) {
  return (
    <div className="flex flex-col gap-2" data-parts-agree="stacked charge">
      <Button variant="charge" onClick={onAccept}>Turn on and accept charges</Button>
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
    </div>
  );
}
