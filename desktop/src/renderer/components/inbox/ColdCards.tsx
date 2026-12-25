// Inbox cards written for someone who remembers nothing, DRAWN for a design round (inbox-drawing.ts): nothing is real.
//
// WHY (Destin, manager-chat E-1): he runs several features at once and comes back to a question not knowing which piece
// of work it belongs to, what it needs from him, or how much it matters. So the bigger job leads, not the chat's name,
// and every card says why it exists, where it is, what each choice leads to, and how much it asks of him.
// `?inbox=full|short|jobs|away|snooze|snoozed|reset` picks the drawing.
import React, { useState } from 'react';
import { Button, Chip, Menu, MenuItem, Pill, TextInput } from '../ui';
import { ChipRow } from '../marketplace/FactChips';
import { Bar, Glyph, Heading, Working } from './InboxParts';
import { COLD, STOPPED, WORKING, type ColdCard } from './inbox-drawing';

const Labelled = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div><div className="text-xs text-fg-muted">{label}</div><div className="text-fg-2 mt-0.5">{children}</div></div>
);
/** What it asks of the person, before they decide: time, what waits on it, whether it can be changed later. */
const Weight = ({ c }: { c: ColdCard }) => (
  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
    <Labelled label="Takes">{c.effort}</Labelled>
    <Labelled label="Holding up">{c.holding}</Labelled>
    <Labelled label="Changing your mind">{c.undo}</Labelled>
  </div>
);
const Story = ({ c }: { c: ColdCard }) => (
  <div className="flex flex-col gap-3 text-sm">
    <Labelled label="Why this exists">{c.started}</Labelled>
    <Labelled label="Where it is now">{c.now}</Labelled>
    <Labelled label="What you're deciding">{c.about}</Labelled>
  </div>
);
/** WHY each choice carries its result: a bare "Leave it out" means nothing to someone who forgot the question. */
function Choices({ c }: { c: ColdCard }) {
  return (
    <div className="flex flex-col gap-2">
      {c.choices.map((o, i) => (
        <div key={o.label} className="surface-1 bg-inset/50 border border-edge-card rounded-lg px-3 py-2.5 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm text-fg">{o.label}{i === 0 && <Pill tone="info">Suggested</Pill>}</div>
            <div className="text-xs text-fg-2 mt-0.5">{o.leads}</div>
          </div>
          <Button size="sm" variant={i === 0 ? 'primary' : 'secondary'}>Choose</Button>
        </div>
      ))}
      {c.typed && <TextInput size="sm" placeholder="Or write your own answer" aria-label="Write your own answer" />}
    </div>
  );
}
const TIMES = ['30 minutes', '1 hour', '3 hours', '6 hours', '12 hours', '1 day'];
function Snooze({ open: startOpen }: { open: boolean }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <Menu open={open} onOpenChange={setOpen} align="right" label="Snooze for" className="min-w-32 z-20"
      trigger={<Button variant="secondary" size="sm" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>Snooze</Button>}>
      {TIMES.map((t) => <MenuItem key={t} onSelect={() => {}}>{t}</MenuItem>)}
    </Menu>
  );
}
function OpenCard({ c, story, job, snoozing = false }: { c: ColdCard; story: boolean; job: boolean; snoozing?: boolean }) {
  return (
    <div className="bg-panel border border-edge rounded-lg p-4 flex flex-col gap-4 card-raised">
      <div className="flex items-start gap-3">
        <Glyph kind={c.kind} />
        <div className="min-w-0 flex-1 flex flex-col gap-1">
          <div className="flex items-center gap-2 min-w-0"><span className="text-sm font-medium text-fg truncate">{job ? c.job : 'Phone numbers'}</span><Pill tone={c.tone} dot>{c.status}</Pill></div>
          <div className="flex min-w-0"><ChipRow>{job && <Chip>{c.project}</Chip>}<Chip>{c.step}</Chip></ChipRow></div>
        </div>
        <span className="shrink-0 text-2xs text-fg-muted">{c.waited}</span>
      </div>
      <div className="text-base text-fg">{c.ask}</div>
      {story && <Story c={c} />}
      <Weight c={c} />
      <Choices c={c} />
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="sm">Open chat</Button>
        <Button variant="secondary" size="sm">{story ? 'Ask about this' : 'Catch me up'}</Button>
        <span className="flex-1" />
        <Snooze open={snoozing} />
      </div>
    </div>
  );
}
function Row({ c, job }: { c: ColdCard; job: boolean }) {
  return (
    <button type="button" className="w-full text-left bg-panel border border-edge rounded-lg px-4 py-3 flex items-center gap-3 card-interactive card-raised">
      <Glyph kind={c.kind} />
      <span className="min-w-0 flex-1 flex flex-col gap-0.5">
        <span className="flex items-center gap-2 min-w-0"><span className="text-sm font-medium text-fg truncate">{job ? c.job : c.ask}</span><Pill tone={c.tone} dot>{c.status}</Pill></span>
        {job && <span className="text-xs text-fg-2 truncate">{c.ask}</span>}
        <span className="text-xs text-fg-muted truncate">{c.effort}</span>
      </span>
      <span className="shrink-0 text-2xs text-fg-muted">{c.waited}</span>
    </button>
  );
}

/** A stopped chat: what happened in plain words, and one way on. */
function StoppedCards() {
  return (
    <>
      <div className="-mb-3"><Bar count={STOPPED.length} /></div>
      {STOPPED.map((s) => (
        <section key={s.id} className="flex flex-col gap-3">
          <div className="flex flex-col gap-0.5"><Heading>{s.job}</Heading><span className="px-1 text-xs text-fg-muted">{s.project}</span></div>
          <div className="bg-panel border border-edge rounded-lg p-4 flex flex-col gap-3 card-raised">
            <div className="flex items-center gap-3"><Glyph kind="stopped" /><span className="min-w-0 flex-1 text-sm text-fg">{s.ask}</span><Pill tone={s.tone} dot>{s.status}</Pill><span className="shrink-0 text-2xs text-fg-muted">{s.waited}</span></div>
            <div className="flex items-center gap-2"><Button variant="secondary" size="sm">Open chat</Button><span className="flex-1" /><Snooze open={false} /><Button size="sm">{s.actions[0].label}</Button></div>
          </div>
        </section>
      ))}
    </>
  );
}

export function ColdCards({ view }: { view: string }) {
  if (view === 'stopped') return <StoppedCards />;
  const jobs = [...new Set(COLD.map((c) => c.job))];
  const grouped = view === 'jobs' || view === 'snooze' || view === 'snoozed' || view === 'reset' || view === 'away';
  const hidden = (c: ColdCard) => (view === 'snoozed' || view === 'reset') && c.id === 'c1';
  return (
    <>
      <div className="-mb-3"><Bar count={COLD.filter((c) => !hidden(c)).length} /></div>
      {view === 'away' && (
        <div className="bg-panel border border-edge rounded-lg p-4 flex flex-col gap-3 card-raised">
          <div className="text-sm font-medium text-fg">You were last here 5 weeks ago</div>
          <div className="text-sm text-fg-2">Three jobs finished, and three are waiting for you. Nothing went wrong. Online sign-ups matter most: they can open once you answer two questions, about 11 minutes in all.</div>
          <div className="flex items-center gap-2"><Button variant="secondary" size="sm">See what finished</Button><span className="flex-1" /><Button size="sm">Start with sign-ups</Button></div>
        </div>
      )}
      {grouped ? jobs.map((j) => {
        const cards = COLD.filter((c) => c.job === j && !hidden(c));
        if (cards.length === 0) return null;
        return (
          <section key={j} className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5"><Heading>{j}</Heading><span className="px-1 text-xs text-fg-muted">{cards[0].project}</span></div>
            {cards.map((c) => (c === COLD[0] && view !== 'away' ? <OpenCard key={c.id} c={c} story job={false} snoozing={view === 'snooze'} /> : <Row key={c.id} c={c} job={false} />))}
          </section>
        );
      }) : (
        <section className="flex flex-col gap-3">
          {COLD.map((c, i) => (i === 0 && view !== 'away' ? <OpenCard key={c.id} c={c} story={view === 'full'} job /> : <Row key={c.id} c={c} job />))}
        </section>
      )}
      {grouped && <Working rows={WORKING} />}
      {view === 'snoozed' && (
        <section className="flex flex-col gap-3">
          <Heading count={1}>Snoozed</Heading>
          <div className="bg-panel border border-edge rounded-lg px-4 py-3 flex items-center gap-3 card-raised">
            <Glyph kind="question" />
            <span className="min-w-0 flex-1 flex flex-col gap-0.5"><span className="text-sm font-medium text-fg truncate">{COLD[0].job}</span><span className="text-xs text-fg-2 truncate">{COLD[0].ask}</span><span className="text-xs text-fg-muted">Back at 4:30 PM</span></span>
            <Button variant="secondary" size="sm">Bring back now</Button>
          </div>
        </section>
      )}
    </>
  );
}
