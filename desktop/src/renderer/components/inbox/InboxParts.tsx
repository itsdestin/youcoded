// What every Inbox card shares: its shell, its story, and the quiet buttons at its top right.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Menu, MenuItem, Pill, SectionLabel, Tooltip } from '../ui';
import type { PillTone } from '../ui/Pill';
import BrailleSpinner from '../BrailleSpinner';
import { ChatIcon } from '../Icons';
import { AskFacts } from '../ask-card/AskCard';
import { KindIcon } from '../ask-card/glyphs';
import type { Story } from './inbox-drawing';

/** Room for the list's faded edge. */
const EDGE = 32;
const TIMES = ['30 minutes', '1 hour', '3 hours', '6 hours', '12 hours', '1 day'];

/** `reveal` scrolls a card that opened past the list's edge up until it fits, never past its own top. */
export function Card({ reveal = false, children }: { reveal?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const list = el?.closest('.inbox-scroll');
    if (!reveal || !el || !list) return;
    // Both are watched: lines above the card wrap late, and the list gets shorter as a phone's bottom bar arrives.
    const watch = new ResizeObserver(() => {
      const card = el.getBoundingClientRect();
      const view = list.getBoundingClientRect();
      list.scrollTop += Math.max(0, Math.min(card.bottom + EDGE - view.bottom, card.top - EDGE - view.top));
    });
    watch.observe(list);
    if (list.firstElementChild) watch.observe(list.firstElementChild);
    return () => watch.disconnect();
  }, [reveal]);
  return <div ref={ref} className="inbox-card bg-inset border border-edge-card card-raised">{children}</div>;
}

export function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <SectionLabel className="px-4">{label}</SectionLabel>
      {children}
    </section>
  );
}

/** The second line of anything closed: its project, then what tells it apart. `last` is never cut short. */
export function WhereLine({ project, more, last }: { project: string; more: string; last?: string }) {
  return (
    <span className="flex items-center gap-1 min-w-0 pt-1 text-xs leading-4 text-fg-2">
      <KindIcon name="folder" className="w-3.5 h-3.5" /><span className="truncate">{project} · {more}</span>{last && <span className="-ml-1 shrink-0 whitespace-pre"> · {last}</span>}
    </span>
  );
}

export function StoryFacts({ story, chat, project, saved }: { story: Story; chat: string; project: string; saved?: boolean }) {
  return (
    <div className="inbox-story">
      <AskFacts rows={[{ name: 'Why', value: story.why }, { name: 'Now', value: story.now }]} />
      <div className="tapered-rule" />
      <AskFacts rows={[...(story.holds ? [{ name: 'Holds up', value: story.holds }] : []), ...(story.takes ? [{ name: 'Takes', value: story.takes }] : []), { name: 'Chat', value: `${chat}, in ${project}${saved ? '. It closed with YouCoded. Your answer opens it again.' : ''}` }]} />
    </div>
  );
}

/** Holds the background's place, so the choices below do not jump when it arrives. */
export function WritingStory() {
  return <div className="inbox-story inbox-writing text-sm text-fg-2" role="status"><BrailleSpinner size="sm" />Writing the background…</div>;
}

/** What happens next, with its one button at the end of the line. */
export function WayOn({ words, where, children }: { words: string; where?: ReactNode; children: ReactNode }) {
  return <div className="ask-panel inbox-way-on"><div className="min-w-0 flex-1 text-fg">{words}{where}</div>{children}</div>;
}

export function QuietButton({ label, expanded, onClick, children }: { label: string; expanded?: boolean; onClick?: () => void; children: ReactNode }) {
  return (
    <Tooltip text={label}>
      <Button variant="ghost" size="icon" aria-label={label} aria-haspopup={expanded === undefined ? undefined : 'menu'} aria-expanded={expanded} onClick={onClick}>{children}</Button>
    </Tooltip>
  );
}

/** One status, then the three things every card can do besides being answered. */
export function CardTools({ tone, status, chat, snoozing = false }: { tone: PillTone; status: string; chat: string; snoozing?: boolean }) {
  const [open, setOpen] = useState(snoozing);
  return (
    <div className="inbox-tools">
      <Pill tone={tone} dot>{status}</Pill>
      <span className="flex items-center gap-0.5">
        <QuietButton label={`Open ${chat}`}><KindIcon name="open" className="w-4 h-4" /></QuietButton>
        <QuietButton label="Ask the manager about this"><ChatIcon className="w-4 h-4" /></QuietButton>
        <Menu open={open} onOpenChange={setOpen} align="right" label="Snooze for" className="min-w-32 whitespace-normal"
          trigger={<QuietButton label="Snooze" expanded={open} onClick={() => setOpen(!open)}><KindIcon name="clock" className="w-4 h-4" /></QuietButton>}>
          {TIMES.map((t) => <MenuItem key={t} onSelect={() => {}}>{t}</MenuItem>)}
        </Menu>
      </span>
    </div>
  );
}
