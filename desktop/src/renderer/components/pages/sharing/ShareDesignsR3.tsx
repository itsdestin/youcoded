// Pages sharing: DESIGN DRAWINGS for five screens nobody had drawn yet (round 3, 2026-12-11). Workbench pictures only.
//
// WHY this file exists: personal details found, suggested automations, notes for the assistant, a plugin's page and pages in the
// marketplace were approved in words but never drawn, so they are not built. These are the options the owner will choose between.
// WHY they cannot reach the real app: nothing here is imported by a real screen. The host at the bottom is mounted only by the
// photo-only build (index.tsx, like the icon sheet), and each drawing opens only by a screen name from the workbench list
// (dev/workbench/screens/pages.ts, "r3-" names), so there is no product switch to leave behind. Sample words only; nothing calls a backend.
// WHY only shared parts: every piece is the app's own (Dialog, SettingRow, SectionLabel, CARD_LEVEL_1/2, Toggle, Checkbox, SegmentedTabs,
// Button, Callout, Chip, ChipRow, JobGlyph, DetailPage, PreparedList, AddConfirm). Nothing has its own look.
import React, { useEffect, useState } from 'react';
import {
  Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, Checkbox, Chip, Dialog, SectionLabel, SegmentedTabs, SettingRow, Toggle,
} from '../../ui';
import { ChipRow } from '../../marketplace/FactChips';
import { JobGlyph } from '../../automations/AutomationDetails';
import { useScreenOpen, ScreenMark } from '../../../shoot-mode';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import { AddConfirm } from './ShareDesignsR2';
import { PreparedList } from './SharePieces';
import { setDrawnTray, setDrawnSlot } from './share-drawing-tray';
import type { AutomationSummary } from '../../../../shared/automation-types';
import type { PageConnection } from '../../../../shared/pages-types';

// ── Sample words (the Money page, as in every earlier picture) ───────────────────────────────────────────────
const DID = ['Took out your account names and balances', 'Included the program and its template: 2 files', 'Wrote setup steps for their assistant'];
const NAV_PERSON = 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 20c0-4 4-6 8-6s8 2 8 6';
const glyph = (d: string) => (
  <svg className="w-5 h-5 text-fg-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
/** The same large icon tile the Add a page rows use. */
function Tile({ d }: { d: string }) {
  return <span className="inline-flex w-9 h-9 rounded-md bg-inset border border-edge-dim items-center justify-center">{glyph(d)}</span>;
}

type Found = { id: string; text: string; what: string; where: string; standIn: string };
const FOUND: Found[] = [
  { id: 'mail', text: 'sam.rivera@gmail.com', what: 'Email address', where: 'in the page', standIn: 'you@example.com' },
  { id: 'phone', text: '(555) 013-2290', what: 'Phone number', where: 'in the page', standIn: '(000) 000-0000' },
  { id: 'home', text: '/home/sam/Money', what: 'Home folder', where: 'in bills.mjs', standIn: '/home/you/Money' },
];

/** Step 1 of the Share popup with a slot for what each design adds. Same title, step line, cards and Continue as the built popup
 *  (PublishPopupR2), so the only thing that differs between options is the new part. */
function StepOne({ screen, before, after, continueOff, onClose }: { screen: string; before?: React.ReactNode; after?: React.ReactNode; continueOff?: boolean; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Share Money" subtitle="Step 1 of 3"
      footer={<div className="flex flex-col gap-2 [&>*]:w-full"><Button disabled={continueOff}>Continue</Button></div>}>
      <div className="flex flex-col gap-4">
        <section>
          <SectionLabel className="mb-2">What the assistant did</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}><PreparedList lines={DID} /></div>
        </section>
        {before}
        <section>
          <SectionLabel className="mb-2">Include with the page</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}>
            <SettingRow variant="item" title="Your entries" description="Your 14 bills and 3 accounts. Off: the page arrives empty."
              control={<Toggle checked={false} onChange={() => {}} aria-label="Include your entries" />} />
          </div>
        </section>
        {after}
      </div>
    </Dialog>
  );
}

// ── 1. Personal details found ────────────────────────────────────────────────────────────────────────────────
/** Option A: each found thing is a row in step 1 with Keep / Take out; Continue waits until every row has an answer. */
function PersonalA({ screen, answered, onClose }: { screen: string; answered: Record<string, 'keep' | 'out'>; onClose: () => void }) {
  const [ans, setAns] = useState(answered);
  const left = FOUND.filter((f) => !ans[f.id]).length;
  const narrow = useNarrowViewport();
  return (
    <StepOne screen={screen} onClose={onClose} continueOff={left > 0}
      before={(
        <section>
          <SectionLabel className="mb-2">Looks personal</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
            <div className="text-xs text-fg-muted leading-relaxed">Choose for each. Taking one out swaps it for a stand-in, like you@example.com.</div>
            {FOUND.map((f) => {
              const tabs = (
                <SegmentedTabs variant="nested" aria-label={`What to do with ${f.text}`} value={ans[f.id] ?? ''}
                  onChange={(v) => setAns((a) => ({ ...a, [f.id]: v as 'keep' | 'out' }))}
                  tabs={[{ id: 'keep', label: 'Keep' }, { id: 'out', label: <span className="whitespace-nowrap">Take out</span> }]} />
              );
              const title = <span className="block truncate">{f.text}</span>;
              const desc = `${f.what}, ${f.where}`;
              // WHY below the words on a phone: beside them the two answers squeeze the text to a few letters; the box keeps the row's own look.
              return narrow
                ? <div key={f.id} className={`${CARD_LEVEL_2} p-3 flex flex-col gap-2`}><div className="min-w-0"><div className="text-sm text-fg truncate">{f.text}</div><div className="text-2xs text-fg-muted">{desc}</div></div>{tabs}</div>
                : <SettingRow key={f.id} variant="item" title={title} description={desc} control={tabs} />;
            })}
          </div>
        </section>
      )} />
  );
}

/** Option B, step 1: one row. Nothing to answer; everything is already taken out. */
function PersonalB({ screen, onOpen, onClose }: { screen: string; onOpen: () => void; onClose: () => void }) {
  return (
    <StepOne screen={screen} onClose={onClose}
      before={(
        <section>
          <SectionLabel className="mb-2">Personal details</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}>
            <SettingRow variant="nav" icon={<Tile d={NAV_PERSON} />} title="3 things look personal" description="All taken out. Press to check." onClick={onOpen} />
          </div>
        </section>
      )} />
  );
}

/** Option B, the second view: a page inside the popup (back arrow), one switch per found thing, all on. */
function PersonalBList({ screen, onBack, onClose }: { screen: string; onBack: () => void; onClose: () => void }) {
  const [out, setOut] = useState<Record<string, boolean>>({ mail: true, phone: true, home: true });
  return (
    <Dialog open onClose={onClose} onBack={onBack} size="panel" screen={screen} title="Personal details" subtitle="Share Money">
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
        <div className="text-xs text-fg-muted leading-relaxed">On: taken out, swapped for a stand-in like you@example.com. Off: stays in the page.</div>
        {FOUND.map((f) => (
          <SettingRow key={f.id} variant="item" title={<span className="block truncate">{f.text}</span>} description={`${f.what}, ${f.where}`}
            control={<Toggle checked={out[f.id]} onChange={(on) => setOut((o) => ({ ...o, [f.id]: on }))} aria-label={`Take out ${f.text}`} />} />
        ))}
      </div>
    </Dialog>
  );
}

/** Option C: the assistant already took them out; each line says so and has Undo (or Take out again once undone). */
function PersonalC({ screen, undone, onClose }: { screen: string; undone: string[]; onClose: () => void }) {
  const [back, setBack] = useState<string[]>(undone);
  return (
    <StepOne screen={screen} onClose={onClose}
      before={(
        <section>
          <SectionLabel className="mb-2">Taken out for you</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
            {FOUND.map((f) => {
              const kept = back.includes(f.id);
              return (
                <SettingRow key={f.id} variant="item" title={<span className="block truncate">{kept ? f.text : f.standIn}</span>}
                  description={kept ? `${f.what}. Stays in the page.` : `${f.what}. Was ${f.text}`}
                  control={<Button variant="secondary" size="sm" onClick={() => setBack((b) => (kept ? b.filter((x) => x !== f.id) : [...b, f.id]))}>{kept ? 'Take out' : 'Undo'}</Button>} />
              );
            })}
          </div>
        </section>
      )} />
  );
}

// ── 3. Notes for the assistant ───────────────────────────────────────────────────────────────────────────────
const NOTES = 'This page keeps track of bills. When the person adds a bill, put it in the Bills list and keep the due dates in order. Ask before deleting anything.';
const CONNECTS: PageConnection[] = [{ id: 'yc', kind: 'youcoded' }];

/** Notes option A: a box in the "Add Money" card with the notes in full and Allow / Don't use; Add goes on with that choice. */
function NotesA({ screen, onClose }: { screen: string; onClose: () => void }) {
  const [pick, setPick] = useState('no');
  return (
    <AddConfirm name="Money" connects={CONNECTS} programs={['bills.mjs']} onClose={onClose} onAdd={onClose} screen={screen}
      extra={(
        <section className="flex flex-col gap-2">
          <SectionLabel>Notes for the assistant</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`}>
            <div className={`${CARD_LEVEL_2} p-3 text-xs text-fg-2 leading-relaxed`}>{NOTES}</div>
            <SegmentedTabs variant="nested" aria-label="Notes for the assistant" value={pick} onChange={setPick}
              tabs={[{ id: 'yes', label: 'Allow' }, { id: 'no', label: 'Don’t use' }]} />
          </div>
        </section>
      )} />
  );
}

/** The slim notice that sits above the chat's message box (the same Callout the keep-my-changes strip is). `changed` is the update case. */
function NotesStrip({ changed }: { changed: boolean }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-canvas" data-notes-strip>
      <Callout tone="info" compact
        actions={<>
          <Button variant="secondary" size="sm">Read</Button>
          <Button variant="secondary" size="sm">Don’t use</Button>
          <Button size="sm">Allow</Button>
        </>}>
        {changed ? 'The notes for the assistant changed.' : 'This page came with notes for the assistant.'}
      </Callout>
    </div>
  );
}

/** What "Read" opens: the notes, and the same two answers. */
function NotesRead({ screen, onClose }: { screen: string; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="panel" screen={screen} title="Notes for the assistant" subtitle="Written by the page’s author"
      footer={<div className="flex items-center justify-end gap-2"><Button variant="secondary" onClick={onClose}>Don’t use</Button><Button onClick={onClose}>Allow</Button></div>}>
      <div className={`${CARD_LEVEL_1} p-3 text-sm text-fg-2 leading-relaxed`}>{NOTES}</div>
    </Dialog>
  );
}

// ── 2. Suggested automations ─────────────────────────────────────────────────────────────────────────────────
type Suggest = { id: string; name: string; chips: string[]; says: string };
const SUGGESTED: Suggest[] = [
  { id: 'a1', name: 'Morning money check', chips: ['Money', 'Daily at 7:00'], says: 'Look at yesterday’s spending on this page. If anything looks unusual, write a short note at the top.' },
  { id: 'a2', name: 'Bills due soon', chips: ['Money', 'Mondays at 8:00'], says: 'List the bills due in the next seven days and tell me.' },
];
const FAKE_JOB = { links: [], start: { kind: 'schedule', every: 'day' } } as unknown as AutomationSummary;

/** One suggested automation in the Automations card's own order: glyph, name and chip row, the words, with the control at the right. */
function SuggestedCard({ a, control }: { a: Suggest; control?: React.ReactNode }) {
  return (
    <div className={`${CARD_LEVEL_2} p-3 flex flex-col gap-2`} data-suggested-automation={a.id}>
      <div className="flex items-start gap-3">
        <JobGlyph job={FAKE_JOB} />
        <div className="min-w-0 flex-1 flex flex-col gap-1">
          <span className="text-sm font-medium text-fg truncate">{a.name}</span>
          <div className="flex min-w-0"><ChipRow>{a.chips.map((c) => <Chip key={c}>{c}</Chip>)}</ChipRow></div>
        </div>
        {control}
      </div>
      <div className="text-xs text-fg-2 line-clamp-2">{a.says}</div>
    </div>
  );
}

/** Automations option A: each suggestion is a box with a tick; only ticked ones come along, all switched off. */
function AutoA({ screen, ticked, onClose }: { screen: string; ticked: string[]; onClose: () => void }) {
  const [on, setOn] = useState(ticked);
  return (
    <AddConfirm name="Money" connects={CONNECTS} programs={['bills.mjs']} onClose={onClose} onAdd={onClose} screen={screen}
      extra={(
        <section className="flex flex-col gap-2">
          <SectionLabel>Suggested automations</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
            <div className="text-xs text-fg-muted leading-relaxed">Tick the ones you want. They arrive switched off.</div>
            {SUGGESTED.map((a) => (
              <SuggestedCard key={a.id} a={a}
                control={<Checkbox checked={on.includes(a.id)} onChange={(v) => setOn((o) => (v ? [...o, a.id] : o.filter((x) => x !== a.id)))} aria-label={`Add ${a.name}`} />} />
            ))}
          </div>
        </section>
      )} />
  );
}

/** Automations option B: the same boxes with nothing to tick; every one comes along, switched off. */
function AutoB({ screen, onClose }: { screen: string; onClose: () => void }) {
  return (
    <AddConfirm name="Money" connects={CONNECTS} programs={['bills.mjs']} onClose={onClose} onAdd={onClose} screen={screen}
      extra={(
        <section className="flex flex-col gap-2">
          <SectionLabel>Suggested automations</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
            <div className="text-xs text-fg-muted leading-relaxed">They arrive switched off. Turn one on in Automations.</div>
            {SUGGESTED.map((a) => <SuggestedCard key={a.id} a={a} />)}
          </div>
        </section>
      )} />
  );
}

/** Automations option C: one row in the card; it opens a page inside the popup with the same ticked boxes. */
function AutoC({ screen, onOpen, onClose }: { screen: string; onOpen: () => void; onClose: () => void }) {
  return (
    <AddConfirm name="Money" connects={CONNECTS} programs={['bills.mjs']} onClose={onClose} onAdd={onClose} screen={screen}
      extra={(
        <section className="flex flex-col gap-2">
          <SectionLabel>Suggested automations</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3`}>
            <SettingRow variant="nav" icon={<Tile d="M12 6v6l4 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z" />} title="2 suggested" description="None added yet. Press to choose." onClick={onOpen} />
          </div>
        </section>
      )} />
  );
}

function AutoCList({ screen, onBack, onClose }: { screen: string; onBack: () => void; onClose: () => void }) {
  const [on, setOn] = useState<string[]>([]);
  return (
    <Dialog open onClose={onClose} onBack={onBack} size="panel" screen={screen} title="Suggested automations" subtitle="Add Money">
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
        <div className="text-xs text-fg-muted leading-relaxed">Tick the ones you want. They arrive switched off.</div>
        {SUGGESTED.map((a) => (
          <SuggestedCard key={a.id} a={a}
            control={<Checkbox checked={on.includes(a.id)} onChange={(v) => setOn((o) => (v ? [...o, a.id] : o.filter((x) => x !== a.id)))} aria-label={`Add ${a.name}`} />} />
        ))}
      </div>
    </Dialog>
  );
}

// ── The host: opens a drawing by screen name, in the photo-only build only (index.tsx) ──────────────────────
export default function ShareDesignsR3() {
  // WHY the name is kept with the view: a phone picture has its own screen name (`...-phone`), and the shot only counts when the mark
  // on screen is the name it asked for.
  const [shown, setShown] = useState<{ view: string; name: string } | null>(null);
  const view = shown?.view ?? null;
  const name = shown?.name ?? '';
  const setView = (v: string | null, n?: string) => setShown(v ? { view: v, name: n ?? name } : null);
  // The same name with its state swapped (personal-b to personal-b-list), keeping a trailing -phone.
  const sib = (from: string, to: string) => name.replace(from, to);
  // Personal details found
  useScreenOpen('pages/page/page-money/r3-personal-a', () => setView('personal-a', 'pages/page/page-money/r3-personal-a'));
  useScreenOpen('pages/page/page-money/r3-personal-a-phone', () => setView('personal-a', 'pages/page/page-money/r3-personal-a-phone'));
  useScreenOpen('pages/page/page-money/r3-personal-a-end', () => setView('personal-a', 'pages/page/page-money/r3-personal-a-end'));
  useScreenOpen('pages/page/page-money/r3-personal-b', () => setView('personal-b', 'pages/page/page-money/r3-personal-b'));
  useScreenOpen('pages/page/page-money/r3-personal-b-phone', () => setView('personal-b', 'pages/page/page-money/r3-personal-b-phone'));
  useScreenOpen('pages/page/page-money/r3-personal-b-list', () => setView('personal-b-list', 'pages/page/page-money/r3-personal-b-list'));
  useScreenOpen('pages/page/page-money/r3-personal-b-list-phone', () => setView('personal-b-list', 'pages/page/page-money/r3-personal-b-list-phone'));
  useScreenOpen('pages/page/page-money/r3-personal-c', () => setView('personal-c', 'pages/page/page-money/r3-personal-c'));
  useScreenOpen('pages/page/page-money/r3-personal-c-phone', () => setView('personal-c', 'pages/page/page-money/r3-personal-c-phone'));
  useScreenOpen('pages/page/page-money/r3-personal-c-undone', () => setView('personal-c-undone', 'pages/page/page-money/r3-personal-c-undone'));
  // Notes for the assistant
  useScreenOpen('pages/library/r3-notes-a', () => setView('notes-a', 'pages/library/r3-notes-a'));
  useScreenOpen('pages/library/r3-notes-a-phone', () => setView('notes-a', 'pages/library/r3-notes-a-phone'));
  useScreenOpen('pages/page/page-money/r3-notes-b', () => setView('notes-b', 'pages/page/page-money/r3-notes-b'));
  useScreenOpen('pages/page/page-money/r3-notes-b-phone', () => setView('notes-b', 'pages/page/page-money/r3-notes-b-phone'));
  useScreenOpen('pages/page/page-money/r3-notes-b-changed', () => setView('notes-b-changed', 'pages/page/page-money/r3-notes-b-changed'));
  useScreenOpen('pages/page/page-money/r3-notes-b-read', () => setView('notes-b-read', 'pages/page/page-money/r3-notes-b-read'));
  useScreenOpen('pages/page/page-money/r3-notes-b-read-phone', () => setView('notes-b-read', 'pages/page/page-money/r3-notes-b-read-phone'));
  // Suggested automations
  useScreenOpen('pages/library/r3-auto-a', () => setView('auto-a', 'pages/library/r3-auto-a'));
  useScreenOpen('pages/library/r3-auto-a-phone', () => setView('auto-a', 'pages/library/r3-auto-a-phone'));
  useScreenOpen('pages/library/r3-notes-a-end', () => setView('notes-a', 'pages/library/r3-notes-a-end'));
  useScreenOpen('pages/library/r3-auto-a-end', () => setView('auto-a', 'pages/library/r3-auto-a-end'));
  useScreenOpen('pages/library/r3-auto-b', () => setView('auto-b', 'pages/library/r3-auto-b'));
  useScreenOpen('pages/library/r3-auto-b-phone', () => setView('auto-b', 'pages/library/r3-auto-b-phone'));
  useScreenOpen('pages/library/r3-auto-c', () => setView('auto-c', 'pages/library/r3-auto-c'));
  useScreenOpen('pages/library/r3-auto-c-phone', () => setView('auto-c', 'pages/library/r3-auto-c-phone'));
  useScreenOpen('pages/library/r3-auto-c-list', () => setView('auto-c-list', 'pages/library/r3-auto-c-list'));
  useScreenOpen('pages/library/r3-auto-c-list-phone', () => setView('auto-c-list', 'pages/library/r3-auto-c-list-phone'));

  const close = () => setShown(null);
  // WHY no Escape handler of its own: each Dialog closes itself on Escape through the app's own close stack, which is what
  // shoot's Escape check measures; a window listener here also closed the page underneath.
  // The notes strip is not a popup: it fills the slot above the chat's message box (share-drawing-tray.ts).
  const strip = view === 'notes-b' || view === 'notes-b-changed';
  useEffect(() => {
    if (!strip) return undefined;
    setDrawnTray(<><ScreenMark name={name} /><NotesStrip changed={view === 'notes-b-changed'} /></>);
    return () => setDrawnTray(null);
  }, [strip, view, name]);

  const popup = (() => {
    switch (view) {
      case 'personal-a': return <PersonalA screen={name} answered={{ mail: 'out' }} onClose={close} />;
      case 'personal-b': return <PersonalB screen={name} onOpen={() => setView('personal-b-list', sib('r3-personal-b', 'r3-personal-b-list'))} onClose={close} />;
      case 'personal-b-list': return <PersonalBList screen={name} onBack={() => setView('personal-b', sib('r3-personal-b-list', 'r3-personal-b'))} onClose={close} />;
      case 'personal-c': return <PersonalC screen={name} undone={[]} onClose={close} />;
      case 'personal-c-undone': return <PersonalC screen={name} undone={['mail']} onClose={close} />;
      case 'notes-a': return <NotesA screen={name} onClose={close} />;
      case 'notes-b-read': return <NotesRead screen={name} onClose={close} />;
      case 'auto-a': return <AutoA screen={name} ticked={['a1']} onClose={close} />;
      case 'auto-b': return <AutoB screen={name} onClose={close} />;
      case 'auto-c': return <AutoC screen={name} onOpen={() => setView('auto-c-list', sib('r3-auto-c', 'r3-auto-c-list'))} onClose={close} />;
      case 'auto-c-list': return <AutoCList screen={name} onBack={() => setView('auto-c', sib('r3-auto-c-list', 'r3-auto-c'))} onClose={close} />;
      default: return null;
    }
  })();
  // WHY the popup goes into the app's own tree (the 'app' slot in App.tsx): only there is it inside the close-key stack, so Escape
  // closes exactly the popup, as shoot's Escape check measures.
  useEffect(() => {
    setDrawnSlot('app', popup);
    return () => setDrawnSlot('app', null);
  }, [view, name]);
  return null;
}
