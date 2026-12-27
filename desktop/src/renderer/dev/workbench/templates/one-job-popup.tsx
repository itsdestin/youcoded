/**
 * @name One-job popup
 * @kind surface template
 * @job A small popup that does one thing: rename, confirm, delete, enter a key.
 * @picture template/one-job-popup, template/one-job-popup-delete
 * @instead Fields or buttons straight on the popup, or buttons left under the card
 * @surfaces chat/rename-session, projects/remove, settings/assistant/cloud/openrouter/key
 * @dont dont/one-job-popup
 * @approved yes
 */
import { useState } from 'react';
import { Button, ConsentRow, Dialog, OneJobCard, OneJobHint, OneJobLabel, OneJobText, TextInput } from '../../../components/ui';

export function RenamePagePopup({ name, onSave, onClose }: { name: string; onSave: (name: string) => void; onClose: () => void }) {
  const [draft, setDraft] = useState(name);
  const ready = draft.trim().length > 0;
  return (
    <Dialog open onClose={onClose} title="Rename page" screen="template/one-job-popup">
      <form onSubmit={(e) => { e.preventDefault(); if (ready) onSave(draft.trim()); }}>
        <OneJobCard actions={<>
          <Button type="submit" disabled={!ready}>Save</Button>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
        </>}>
          <div>
            <OneJobLabel htmlFor="page-name">Page name</OneJobLabel>
            <TextInput id="page-name" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus className="w-full" />
            <OneJobHint>People you shared this page with will see the new name.</OneJobHint>
          </div>
        </OneJobCard>
      </form>
    </Dialog>
  );
}

export function DeletePagePopup({ name, onDelete, onClose }: { name: string; onDelete: () => void; onClose: () => void }) {
  const [understood, setUnderstood] = useState(false);
  return (
    <Dialog open onClose={onClose} layer={3} destructive title="Delete page" screen="template/one-job-popup-delete">
      <OneJobCard actions={<>
        <Button variant="danger" disabled={!understood} title={understood ? undefined : 'Tick the box to continue'} onClick={onDelete}>Delete page</Button>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
      </>}>
        <OneJobText>
          <p>“<span className="font-medium text-fg">{name}</span>” and everything saved in it will be deleted from this computer.</p>
        </OneJobText>
        <ConsentRow checked={understood} onChange={setUnderstood}>I understand that this can’t be undone.</ConsentRow>
      </OneJobCard>
    </Dialog>
  );
}
