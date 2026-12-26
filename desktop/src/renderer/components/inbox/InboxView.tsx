// The Inbox page: what is waiting, grouped by job (else by project), one card open at a time.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, ErrorState, LoadingState, Pill, Select } from '../ui';
import { ChatIcon, ThemeMascot, WelcomeAppIcon } from '../Icons';
import { ScreenMark } from '../../shoot-mode';
import type { InboxAway, InboxItem } from '../../../shared/inbox-types';
import { AskSlot } from '../ask-card/AskSlot';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { useClockText } from '../../hooks/useSecondsTick';
import { ClosedCard, GoneCard, OpenCard, SnoozedRows, WorkingRows, titleOf, type Shown } from './InboxCards';
import { CatchUp } from './CatchUp';
import { Group } from './InboxParts';
import { refreshInbox, useInbox } from './use-inbox';
import { useProjectName } from './inbox-words';
import { inboxExtras, type InboxChats } from './inbox-extras';

const ALL = '';
/** A card that opens by itself takes a button's place under the pointer: presses wait this long. */
const SETTLE_MS = 500;

interface Gone { item: InboxItem; at: number; how: 'already-answered' | 'closed' }

function AllClear() {
  return (
    <div className="inbox-clear">
      <ThemeMascot small={false} variant="welcome" fallback={WelcomeAppIcon} className="w-20 h-20 text-fg" />
      <p className="pt-3 text-base font-semibold text-fg">Nothing needs you</p>
      <p className="pt-1 text-sm text-fg-2">The next question or finished job shows up here.</p>
    </div>
  );
}

interface ListProps {
  items: InboxItem[];
  /** The catch-up card is up: every other card stays closed until pressed. */
  away?: InboxAway;
  project: (cwd: string) => string;
  filter: string;
  onShowAll: () => void;
  onOpenChat: (sessionId: string) => void;
}

function InboxList({ items, away, project, filter, onShowAll, onOpenChat }: ListProps) {
  const dispatch = useArtifactDispatch();
  const [gone, setGone] = useState<Gone[]>([]);
  const shown: Shown[] = items.map((item) => ({ item, project: project(item.cwd) })).filter((s) => filter === ALL || s.project === filter);
  const cards = shown.filter((s) => s.item.kind !== 'working' && !s.item.snoozedUntil && !gone.some((g) => g.item.id === s.item.id));
  // A card a late press closed keeps its place until it is dismissed.
  for (const g of gone) cards.splice(Math.min(g.at, cards.length), 0, { item: g.item, project: project(g.item.cwd) });
  const working = shown.filter((s) => s.item.kind === 'working');
  const snoozed = shown.filter((s) => s.item.snoozedUntil);

  // Held once chosen, so a list that reorders never swaps the card being read.
  const [chosen, setChosen] = useState<{ id: string; pressed: boolean } | null>(null);
  // A stopped card asks nothing, so it is always shown whole and never takes the one open place.
  const whole = (item: InboxItem) => !away && item.kind === 'stopped';
  const askable = cards.filter((c) => !whole(c.item));
  const first = askable[0]?.item.id;
  const held = askable.some((c) => c.item.id === chosen?.id) && (!away || chosen!.pressed);
  const openId = held ? chosen!.id : away ? undefined : first;
  // A card that opens, appears or moves may be under a click aimed at something else, so presses on it wait. It moved
  // when what is above it changed; a press the person made to open it changes neither.
  const places = useRef(new Map<string, { above: string; readyAt: number }>());
  const drawn = useRef<{ filter: string } | null>(null);
  const readyAt = useRef(0);
  useEffect(() => {
    if (openId === chosen?.id) return;
    setChosen(openId ? { id: openId, pressed: false } : null);
  }, [openId, chosen]);
  if (openId !== chosen?.id && chosen) readyAt.current = performance.now() + SETTLE_MS;

  const groups = new Map<string, Shown[]>();
  for (const card of cards) {
    const label = card.item.background?.job ?? card.project;
    groups.set(label, [...(groups.get(label) ?? []), card]);
  }
  // Another project chosen redraws the list under the person's own press.
  if (drawn.current && drawn.current.filter !== filter) places.current.clear();
  const settling = !!drawn.current && drawn.current.filter === filter;
  drawn.current = { filter };
  const above: string[] = away ? ['catch-up'] : [];
  for (const { item } of [...groups.values()].flat()) {
    const key = above.join('\n');
    const was = places.current.get(item.id);
    if (!was || was.above !== key) places.current.set(item.id, { above: key, readyAt: settling ? performance.now() + SETTLE_MS : 0 });
    // A card a late press replaced is shorter, so what is under it moved too.
    above.push(gone.some((g) => g.item.id === item.id) ? `${item.id} gone` : item.id);
  }

  const openChat = useCallback((item: InboxItem) => {
    if (item.sessionId) { onOpenChat(item.sessionId); return; }
    window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: {
      claudeSessionId: item.conversationId, projectSlug: item.projectSlug, projectPath: item.cwd,
      provider: item.provider === 'claude' ? undefined : item.provider, binding: item.binding,
    } }));
    dispatch({ type: 'PAGE_VIEW_CLOSED' });
  }, [onOpenChat, dispatch]);

  const listed = items.filter((i) => i.kind !== 'working' && !i.snoozedUntil);
  const start = listed.find((i) => !i.stop?.carry);
  const caughtUp = () => { void window.claude.inbox!.here(true); };

  return (
    <div className="flex flex-col gap-4">
      {away && (
        <CatchUp away={away} items={listed} first={start && { title: titleOf(start) }} onClose={caughtUp}
          onStart={() => { onShowAll(); setChosen({ id: start!.id, pressed: true }); caughtUp(); }} />
      )}
      {cards.length === 0 && !away && <AllClear />}
      {[...groups].map(([label, group]) => (
        <Group key={label} label={label}>
          {group.map((c) => {
            const moved = places.current.get(c.item.id)!.readyAt;
            const slot = (card: ReactNode, ready = moved) => <AskSlot key={c.item.id} place={{ readyAt: ready }}>{card}</AskSlot>;
            const late = gone.find((g) => g.item.id === c.item.id);
            if (late) return slot(<GoneCard item={c.item} how={late.how} onDismiss={() => setGone((all) => all.filter((g) => g.item.id !== c.item.id))} />);
            if (whole(c.item)) return slot(<OpenCard {...c} onOpenChat={() => openChat(c.item)} onGone={() => {}} />);
            if (c.item.id !== openId) return slot(<ClosedCard {...c} onOpen={() => setChosen({ id: c.item.id, pressed: true })} />);
            return slot(
              <OpenCard {...c} reveal={c.item.id !== first} onOpenChat={() => openChat(c.item)}
                onGone={(how) => setGone((all) => [...all, { item: c.item, how, at: cards.indexOf(c) }])} />,
              Math.max(moved, readyAt.current),
            );
          })}
        </Group>
      ))}
      {working.length > 0 && <Group label="Working"><WorkingRows rows={working} /></Group>}
      {snoozed.length > 0 && <Group label="Snoozed"><SnoozedRows rows={snoozed} /></Group>}
    </div>
  );
}

export function InboxView({ narrow, sessions, onOpenChat }: {
  narrow: boolean;
  sessions?: InboxChats;
  onOpenChat: (sessionId: string) => void;
}) {
  const { snapshot, failed } = useInbox();
  const project = useProjectName();
  const [picked, setPicked] = useState(ALL);
  const [asking, setAsking] = useState(false);
  // Redraws the ages once a minute.
  useClockText(true, (now) => String(Math.floor(now / 60_000)));
  const { Side } = inboxExtras();

  const items = snapshot?.items ?? [];
  const projects = [...new Set(items.map((i) => project(i.cwd)))].sort((a, b) => a.localeCompare(b));
  const filter = projects.includes(picked) ? picked : ALL;
  const waiting = items.filter((i) => i.kind !== 'working' && !i.snoozedUntil && (filter === ALL || project(i.cwd) === filter));
  const stopped = waiting.length > 0 && waiting.every((i) => i.kind === 'stopped');
  return (
    <div className="inbox absolute inset-0 flex flex-col">
      {snapshot && <ScreenMark name="inbox" />}
      <div className="scroll-mask overflow-y-auto inbox-scroll">
        <div className="inbox-column">
          <div className="inbox-top">
            <Select className="inbox-projects" aria-label="Project" value={filter} onChange={setPicked}
              options={[{ value: ALL, label: 'All projects' }, ...projects.map((p) => ({ value: p, label: p }))]} />
            <span className="flex-1" />
            {waiting.length > 0 && <Pill>{waiting.length} {stopped ? 'stopped' : waiting.length === 1 ? 'needs you' : 'need you'}</Pill>}
          </div>
          {snapshot ? <InboxList items={items} away={snapshot.away} project={project} filter={filter} onShowAll={() => setPicked(ALL)} onOpenChat={onOpenChat} />
            : failed ? <ErrorState message="The Inbox could not be read." onRetry={refreshInbox} />
            : <LoadingState what="the Inbox" />}
        </div>
      </div>
      {Side && narrow && <div className="px-4 py-3"><Button size="footer" className="w-full text-sm" onClick={() => setAsking(true)}><ChatIcon className="w-4 h-4" />Ask the manager</Button></div>}
      {Side && narrow && asking && <div className="absolute inset-0 z-20 bg-canvas"><Side sessions={sessions} onClose={() => setAsking(false)} /></div>}
    </div>
  );
}
