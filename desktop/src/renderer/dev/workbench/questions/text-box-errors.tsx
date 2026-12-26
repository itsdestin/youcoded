// Three ways for an error to show that it belongs to its text box.
import { useState } from 'react';
import { Button, CARD_LEVEL_1, InputGroup, OneJobHint, OneJobLabel, Pill, SectionLabel, Textarea } from '../../../components/ui';
import { Mark } from './notices';

export type BoxErrorLook = 'under' | 'joined' | 'inside';

export function BoxErrorForm({ look }: { look: BoxErrorLook }) {
  const [handle, setHandle] = useState('maya');
  const taken = handle.trim().toLowerCase() === 'maya';
  const box = (
    <InputGroup>
      <InputGroup.Field id="box-handle" value={handle} onChange={(e) => setHandle(e.target.value)} aria-invalid={taken} aria-describedby="box-error" />
      {taken && look === 'inside'
        ? <span id="box-error" role="alert" className="pr-2 flex"><Pill tone="danger">Already taken</Pill></span>
        : <Button size="sm" disabled={taken || !handle.trim()}>Save</Button>}
    </InputGroup>
  );
  const words = `@${handle.trim()} is already taken.`;
  return (
    <section>
      <SectionLabel className="mb-2">Your profile</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <div>
          <OneJobLabel htmlFor="box-handle">Handle</OneJobLabel>
          {taken && look === 'joined' ? (
            <div className="rounded-lg border border-destructive/50 bg-destructive/15">
              <div className="*:border-transparent">{box}</div>
              <p id="box-error" role="alert" className="px-3 py-1.5 text-2xs text-fg-2">{words}</p>
            </div>
          ) : <div className={taken ? '*:border-destructive' : ''}>{box}</div>}
          {taken && look === 'under' && <p id="box-error" role="alert" className="mt-1 px-3 flex items-center gap-1.5 text-2xs text-fg-2"><Mark tone="danger" />{words}</p>}
        </div>
        <div>
          <OneJobLabel htmlFor="box-about">About you</OneJobLabel>
          <Textarea id="box-about" rows={3} className="block w-full" />
          <OneJobHint>Friends see this when they open your profile.</OneJobHint>
        </div>
      </div>
    </section>
  );
}
