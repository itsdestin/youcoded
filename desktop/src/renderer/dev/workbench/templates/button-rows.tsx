/**
 * @name Button rows
 * @kind surface template
 * @job Where the buttons go: one, two or three, side by side or stacked, deleting, costing money.
 * @picture template/button-rows
 * @instead A filled button alone at the bottom left, or two outlined buttons with no main one
 * @surfaces chat/rename-session, projects/remove, chat/model-picker/fast-mode, settings/sync
 * @dont dont/button-rows
 */
import { Button } from '../../../components/ui';

/** One button that fits on the line with its words. */
export function ButtonBesideText({ onAction }: { onAction: () => void }) {
  return (
    <div className="flex items-center gap-3">
      <p className="flex-1 min-w-0 text-xs text-fg-2">Sync is off for this project.</p>
      <Button size="sm" onClick={onAction}>Enable sync</Button>
    </div>
  );
}

/** One button on its own line, for something extra under a group. */
export function FollowUpButton({ onAction }: { onAction: () => void }) {
  return <Button variant="secondary" className="w-full" onClick={onAction}>Back up all now</Button>;
}

/** Two buttons in a wide space. They stack at phone width with the filled one on top. */
export function TwoButtons({ onMain, onOther }: { onMain: () => void; onOther: () => void }) {
  return (
    <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2" data-parts-agree="two buttons">
      <Button variant="secondary" onClick={onOther}>Not now</Button>
      <Button onClick={onMain}>Install update</Button>
    </div>
  );
}

/** An edit page: delete at the far left, balanced by Cancel and Save. */
export function ThreeButtons({ onSave, onCancel, onDelete }: { onSave: () => void; onCancel: () => void; onDelete: () => void }) {
  return (
    <div className="flex flex-col-reverse sm:flex-row gap-2" data-parts-agree="three buttons">
      <Button variant="danger-outline" className="sm:mr-auto" onClick={onDelete}>Delete chip</Button>
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      <Button onClick={onSave}>Save</Button>
    </div>
  );
}

/** Deleting, in a wide space. */
export function RedConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2" data-parts-agree="red confirm">
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      <Button variant="danger" onClick={onConfirm}>Delete list</Button>
    </div>
  );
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
