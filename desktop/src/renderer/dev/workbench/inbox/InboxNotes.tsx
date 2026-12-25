// What the manager keeps between jobs: five notes that open in place.
import { useState, type ReactNode } from 'react';
import { FoldRow } from '../../../components/ui';
import { AskFacts } from '../../../components/ask-card/AskCard';
import { KindIcon, type Glyph } from '../../../components/ask-card/glyphs';
import { QuietButton } from '../../../components/inbox/InboxParts';
import { NOTES } from './drawing';

export function InboxNotes({ more = false }: { more?: boolean }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(more ? ['likes', 'did', 'archived'] : ['goals', 'chats']));
  const toggle = (id: string) => setOpen((was) => { const next = new Set(was); if (!next.delete(id)) next.add(id); return next; });
  const note = (id: string, icon: Glyph, title: string, about: string, body: ReactNode, edit = false) => (
    <FoldRow key={id} open={open.has(id)} onToggle={() => toggle(id)} title={<span className="text-sm">{title}</span>} description={about} icon={<KindIcon name={icon} className="w-4 h-4 text-accent" />}>
      <div className="relative">
        {body}
        {edit && <div className="absolute top-1 right-1"><QuietButton label={`Edit ${title.toLowerCase()}`}><KindIcon name="pencil" className="w-4 h-4" /></QuietButton></div>}
      </div>
    </FoldRow>
  );
  return (
    <div className="inbox-notes flex flex-col gap-2">
      {note('goals', 'flag', 'Goals', `Garden club sign-ups, and ${NOTES.goals.length - 1} more`, <ul className="ask-panel inbox-lines">{NOTES.goals.map((g) => <li key={g}>{g}</li>)}</ul>, true)}
      {note('chats', 'list', 'Chats', `What each of these ${NOTES.chats.length} is for`, (
        <ul className="ask-panel inbox-lines">{NOTES.chats.map((c) => <li key={c.name}><span className="block font-medium text-fg">{c.name}</span><span className="block text-xs leading-snug text-fg-2">{c.value}</span></li>)}</ul>
      ))}
      {note('likes', 'thought', 'How you like things done', `${NOTES.likes.length} decisions, newest first`, <AskFacts rows={NOTES.likes} />, true)}
      {note('did', 'finished', 'What it did for you', `Last: ${NOTES.did[0].value}`, <AskFacts rows={NOTES.did} />)}
      {note('archived', 'archive', 'Archived', 'Finished work. The manager only looks here if you ask.', <AskFacts rows={NOTES.archived} />)}
    </div>
  );
}
