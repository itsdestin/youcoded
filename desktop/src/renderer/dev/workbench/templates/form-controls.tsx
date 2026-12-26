/**
 * @name Form controls
 * @kind component
 * @job Text boxes and pickers inside a card: a box with its button, several lines, a list you can type in, ticks, and what is wrong.
 * @picture component/form-controls
 * @instead The browser’s own boxes, a button beside its box, or an error above the form
 * @surfaces settings/account, settings/development/bug-report
 * @dont dont/settings-group
 * @question How does an error show that it belongs to its text box? (question/box-error-under, question/box-error-joined, question/box-error-inside)
 */
import { useState } from 'react';
import { Button, CARD_LEVEL_1, Checkbox, FieldError, InputGroup, OneJobHint, OneJobLabel, Textarea, TypeableSelect } from '../../../components/ui';

const TAKEN = ['maya'];
const FOLDERS = ['Recipes', 'School', 'Travel'];

export function ProfileForm({ handle: savedHandle, onSaveHandle }: { handle: string; onSaveHandle: (handle: string) => void }) {
  const [handle, setHandle] = useState(savedHandle);
  const [about, setAbout] = useState('');
  const taken = TAKEN.includes(handle.trim().toLowerCase());
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <div>
        <OneJobLabel htmlFor="handle">Handle</OneJobLabel>
        <InputGroup>
          <InputGroup.Field id="handle" value={handle} onChange={(e) => setHandle(e.target.value)} aria-invalid={taken} />
          <Button size="sm" disabled={taken || !handle.trim()} onClick={() => onSaveHandle(handle.trim())}>Save</Button>
        </InputGroup>
        {taken && <FieldError as="p" className="mt-1.5">@{handle.trim()} is already taken.</FieldError>}
      </div>
      <div>
        <OneJobLabel htmlFor="about">About you</OneJobLabel>
        <Textarea id="about" rows={3} value={about} onChange={(e) => setAbout(e.target.value)} className="block w-full" />
        <OneJobHint>Friends see this when they open your profile.</OneJobHint>
      </div>
    </div>
  );
}

export function MoveConversations({ names }: { names: string[] }) {
  const [picked, setPicked] = useState(names.slice(0, 1));
  const [folder, setFolder] = useState('Travel');
  const toggle = (name: string) => setPicked(picked.includes(name) ? picked.filter((p) => p !== name) : [...picked, name]);
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <div role="group" aria-label="Conversations" className="space-y-2">
        {names.map((name) => (
          <div key={name} className="flex items-center gap-2 text-xs text-fg-2">
            <Checkbox checked={picked.includes(name)} onChange={() => toggle(name)} aria-label={name} />
            {name}
          </div>
        ))}
      </div>
      <div>
        <div className="text-xs font-medium text-fg mb-1.5">Folder</div>
        <TypeableSelect aria-label="Folder" value={folder} onCommit={setFolder} options={FOLDERS.map((f) => ({ value: f, label: f }))} />
      </div>
    </div>
  );
}
