// Asked before an update that adds an ability or replaces the person's own changes. Doing nothing
// ("Keep mine") leaves the installed copy as it is.
import { Button, Dialog } from '../ui';
import type { ItemUpdate } from '../../../shared/update-available';
import { announce } from '../../utils/announce';

export function announceKept(name: string): void {
  announce(`Updated ${name}. A copy of the old one was kept in the .youcoded/marketplace/previous folder.`);
}

export default function UpdateAskDialog({ update, onUpdate, onClose }: { update: ItemUpdate; onUpdate(): void; onClose(): void }) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Update ${update.name}?`}
      size="prompt"
      noScreen="Opens only when an update needs a yes; UpdateAsk.test.tsx covers it"
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="lg" onClick={onClose}>Keep mine</Button>
          <Button variant="primary" size="lg" onClick={onUpdate}>Update</Button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3 text-sm text-fg-2">
        {update.changed && <p>You changed this one. Updating replaces it, and your copy is kept.</p>}
        {!!update.abilities?.length && (
          <div>
            <p>The new version can:</p>
            <ul className="list-disc pl-5 mt-1">{update.abilities.map((a) => <li key={a}>{a}</li>)}</ul>
          </div>
        )}
      </div>
    </Dialog>
  );
}
