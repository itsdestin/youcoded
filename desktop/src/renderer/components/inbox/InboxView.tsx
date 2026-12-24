// The Inbox page's body, DRAWN for a design round (see inbox-drawing.ts): nothing it shows is real.
//
// WHY it follows AutomationsView: Destin asked for a built-in page (manager-chat D-2), and Automations is
// the built-in page that already lists what waits for him: same heading row, raised cards and status pills.
// `?inbox=list|cards|split|stopped|notes` picks the drawing; ColdCards.tsx has the later ones.
import React, { useState } from 'react';
import { Button, Chip, Pill, TextInput } from '../ui';
import { ChipRow } from '../marketplace/FactChips';
import { ScreenMark } from '../../shoot-mode';
import { NEEDS_YOU, NOTES, STOPPED, WORKING, type InboxItem } from './inbox-drawing';
import { Bar, Glyph, Heading } from './InboxParts';
import { ColdCards } from './ColdCards';

function Top({ item }: { item: InboxItem }) {
  return (
    <div className="flex items-start gap-3">
      <Glyph kind={item.kind} />
      <div className="min-w-0 flex-1 flex flex-col gap-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-medium text-fg truncate">{item.chat}</span>
          <Pill tone={item.tone} dot>{item.status}</Pill>
        </div>
        <div className="flex min-w-0"><ChipRow><Chip>{item.project}</Chip></ChipRow></div>
      </div>
      <span className="shrink-0 text-2xs text-fg-muted">{item.waited}</span>
    </div>
  );
}
function Facts({ item }: { item: InboxItem }) {
  if (!item.background) return null;
  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="text-fg-2">{item.background}</div>
      {item.suggests && <div className="surface-1 bg-inset/50 border border-edge-card rounded-lg px-3 py-2"><div className="text-fg-muted">It suggests</div><div className="text-fg-2 mt-0.5">{item.suggests}</div></div>}
    </div>
  );
}
function Actions({ item, typing = true }: { item: InboxItem; typing?: boolean }) {
  return (
    <div className="flex flex-col gap-3 mt-auto">
      {item.typed && typing && <TextInput size="sm" placeholder="Or write your own answer" aria-label="Write your own answer" />}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm">Open chat</Button>
        <span className="flex-1" />
        {item.actions.map((a, i) => (
          <Button key={a.label} size="sm" variant={a.danger ? 'danger' : i === item.actions.length - 1 ? 'primary' : 'secondary'}>{a.label}</Button>
        ))}
      </div>
    </div>
  );
}
function FullCard({ item, facts = true, typing = true }: { item: InboxItem; facts?: boolean; typing?: boolean }) {
  return (
    <div className="bg-panel border border-edge rounded-lg p-4 flex flex-col gap-3 card-raised">
      <Top item={item} />
      <div className="text-base text-fg">{item.ask}</div>
      {facts && <Facts item={item} />}
      <Actions item={item} typing={typing} />
    </div>
  );
}
/** A closed row: enough to know what it is; a press opens it in place. */
function ShortRow({ item, on = false, onOpen }: { item: InboxItem; on?: boolean; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} aria-current={on || undefined}
      className={`w-full text-left border rounded-lg px-4 py-3 flex items-center gap-3 card-interactive card-raised ${on ? 'bg-inset border-accent' : 'bg-panel border-edge'}`}>
      <Glyph kind={item.kind} />
      <span className="min-w-0 flex-1 flex flex-col gap-0.5">
        <span className="flex items-center gap-2 min-w-0"><span className="text-sm font-medium text-fg truncate">{item.chat}</span><Pill tone={item.tone} dot>{item.status}</Pill></span>
        <span className="text-xs text-fg-2 truncate">{item.ask}</span>
      </span>
      <span className="shrink-0 text-2xs text-fg-muted">{item.waited}</span>
    </button>
  );
}
function Working({ rows }: { rows: typeof WORKING }) {
  return (
    <section className="flex flex-col gap-3">
      <Heading count={rows.length}>Working</Heading>
      <div className="bg-panel border border-edge rounded-lg px-4 py-1 card-raised">
        {rows.map((w) => (
          <div key={w.chat} className="flex items-center gap-3 py-2.5 text-sm min-w-0">
            <span className="w-2 h-2 rounded-full bg-green-400 shrink-0" aria-hidden="true" />
            <span className="text-fg truncate">{w.chat}</span>
            <span className="flex-1 min-w-0 text-xs text-fg-muted truncate text-right">{w.doing}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
function Notes() {
  const card = 'bg-panel border border-edge rounded-lg p-4 flex flex-col gap-2 card-raised text-sm';
  const Head = ({ t, add }: { t: string; add?: boolean }) => <div className="flex items-center gap-2 min-h-7"><span className="text-sm font-medium text-fg flex-1">{t}</span>{add && <Button variant="secondary" size="sm">Edit</Button>}</div>;
  return (
    <>
      <div className="flex items-center gap-2">
        <h2 className="text-base font-medium text-fg">{NOTES.project} notes</h2>
        <span className="text-xs text-fg-muted">{NOTES.updated}</span>
        <div className="flex-1" />
        <Button variant="secondary" size="sm">Back to inbox</Button>
      </div>
      <div className="grid gap-3 grid-cols-1 sm:grid-cols-2">
        <div className={card}><Head t="Goals" add />{NOTES.goals.map((g) => <div key={g} className="text-fg-2">{g}</div>)}</div>
        <div className={card}><Head t="How you like things done" add />{NOTES.likes.map((g) => <div key={g} className="text-fg-2">{g}</div>)}</div>
        <div className={card}><Head t="Chats" />{NOTES.chats.map((c) => <div key={c.name}><div className="text-fg">{c.name}</div><div className="text-xs text-fg-2">{c.note}</div></div>)}</div>
        <div className={card}><Head t="What it did for you" />{NOTES.did.map((c) => <div key={c.what}><div className="text-fg-2">{c.what}</div><div className="text-xs text-fg-muted">{c.when}</div></div>)}</div>
      </div>
    </>
  );
}

/** `chatRoom`: how much of the right side the open manager covers, so no button sits under it. */
export function InboxView({ chatRoom = 0 }: { chatRoom?: number }) {
  const v = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('inbox') : null;
  const [open, setOpen] = useState(NEEDS_YOU[0].id);
  // With the manager open, the two chats it says it dealt with (fixtures/bubbles/manager-cc.jsonl) are working again.
  const dealt = chatRoom > 0 ? ['signup', 'report'] : [];
  const items = NEEDS_YOU.filter((i) => !dealt.includes(i.id));
  const rows = [...NEEDS_YOU.filter((i) => dealt.includes(i.id)).map((i) => ({ chat: i.chat, project: i.project, doing: 'Carrying on' })), ...WORKING];
  const chosen = items.find((i) => i.id === open) ?? items[0];
  const wide = v === 'cards' || v === 'split' ? 'max-w-5xl' : 'max-w-3xl';
  return (
    <div className="scroll-mask absolute inset-0 overflow-y-auto" style={chatRoom ? { paddingRight: chatRoom } : undefined}>
      <ScreenMark name="inbox" />
      <div className={`w-full ${wide} mx-auto px-4 py-6 flex flex-col gap-6`}>
        {v && ['full', 'short', 'jobs', 'away', 'snooze', 'snoozed', 'reset'].includes(v) ? <ColdCards view={v} /> : v === 'notes' ? <Notes /> : v === 'stopped' ? (
          <section className="flex flex-col gap-3">{STOPPED.map((i) => <FullCard key={i.id} item={i} />)}</section>
        ) : (
          <>
            <div className="-mb-3"><Bar count={items.length} /></div>
            {v === 'split' ? (
              <section className="grid gap-3 grid-cols-1 sm:grid-cols-[2fr_3fr] items-start">
                <div className="flex flex-col gap-3">{items.map((i) => <ShortRow key={i.id} item={i} on={i.id === chosen.id} onOpen={() => setOpen(i.id)} />)}<div className="h-3" /><Working rows={rows} /></div>
                <FullCard item={chosen} />
              </section>
            ) : (
              <>
                <section className="flex flex-col gap-3">
                  {v === 'cards'
                    ? <div className="grid gap-3 grid-cols-1 sm:grid-cols-2">{items.map((i) => <FullCard key={i.id} item={i} />)}</div>
                    : items.map((i) => (i.id === chosen.id ? <FullCard key={i.id} item={i} /> : <ShortRow key={i.id} item={i} onOpen={() => setOpen(i.id)} />))}
                </section>
                <Working rows={rows} />
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
