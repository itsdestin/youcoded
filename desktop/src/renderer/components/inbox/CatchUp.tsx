// The card for someone back after days away. It says only what the list itself knows.
import { AskFacts, AskFrame } from '../ask-card/AskCard';
import { Button, CloseButton } from '../ui';
import type { InboxAway, InboxItem } from '../../../shared/inbox-types';
import { Card, WayOn } from './InboxParts';
import { awayWords } from './inbox-words';

/** The most finished chats named. */
const NAMED = 3;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function CatchUp({ away, items, first, onStart, onClose }: {
  away: InboxAway;
  /** The cards on the list: nothing snoozed or still working. */
  items: InboxItem[];
  /** The first thing that needs the person, and its card's title. */
  first?: { title: string };
  onStart: () => void;
  onClose: () => void;
}) {
  const finished = items.filter((i) => i.kind === 'finished').map((i) => i.title);
  const waiting = items.filter((i) => i.kind !== 'finished' && i.kind !== 'stopped').length;
  const stopped = items.filter((i) => i.kind === 'stopped' && !i.stop?.carry).length;
  const rest = finished.length - NAMED;
  const rows = [
    ...(finished.length ? [{ name: 'Finished', value: [...finished.slice(0, NAMED), ...(rest > 0 ? [`and ${rest} more`] : [])].join('\n') }] : []),
    { name: 'Waiting', value: [
      ...(waiting ? [`${count(waiting, 'thing', 'things')}.`] : []),
      ...(stopped ? [`${count(stopped, 'chat', 'chats')} stopped.`] : []),
    ].join(' ') || 'Nothing is waiting for you.' },
  ];
  return (
    <Card>
      <AskFrame icon="clock" title={`You were last here ${awayWords((away.back ?? Date.now()) - away.since)} ago`}
        aside={<CloseButton label="Close the catch-up" onClick={onClose} />}>
        <AskFacts rows={rows} />
        {first && <WayOn words={`First: ${first.title}`}><Button onClick={onStart}>Start</Button></WayOn>}
      </AskFrame>
    </Card>
  );
}
