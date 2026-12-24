// Automation details — one automation's popup, opened from its card (pages-finish step 4, round 2).
//
// WHY the detail-page shape (guide "Detail pages"; Destin, A-list: "how would i manage/edit
// existing automations?"): a card opens a popup titled by kind, like Plugin details — the subject
// in the top card (name, switch, chips, Run now), then labelled cards in two columns.
//
// Round 2 copy rules, from Destin's review of round 1:
//   - Labels are statements, never questions (A-job: "headers, and labels, should be statements,
//     not questions or open-ended curiosity statements"): Instruction, Schedule, Permissions…
//   - One container per thing (A-runs: "a single concept/item/run/button should always have its
//     own container"): each permission and each run is its own box.
//   - No explanations of how it works on the screens (A-runs): that is the (i) on the page title.
// Settings save as you change them (guide "Popups"); a new automation is kept apart until Create.
import React, { useEffect, useRef, useState } from 'react';
import type { AutomationDevice, AutomationLink, AutomationRun, AutomationStart, AutomationSummary } from '../../../shared/automation-types';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, Chip, ErrorState, LoadingState, Menu, MenuItem, MenuNote, Pill, SectionLabel, SegmentedTabs, Select, SettingRow, Textarea, TextInput, Toggle, Tooltip, TypeableSelect } from '../ui';
import { Dialog } from '../ui/Dialog';
import ModelPicker, { type ModelChoice } from '../model/ModelPicker';
import { ChipRow } from '../marketplace/FactChips';
import { PageGlyph } from '../pages/page-icons';
import { usePages } from '../pages/use-pages';
import { DEFAULT_AUTOMATION_MODEL, type ProposalContext } from '../../../shared/propose-automation';
import { LimitInput, TimeInput } from './CheckedInput';
import { useClaudeInstall } from '../../hooks/useClaudeInstall';
import { CLAUDE_CODE_OUTDATED } from '../../../shared/automation-types';
import { announceFailed } from '../../utils/announce';
import { automationsBridge, publishAutomations } from './use-automations';
import { OUTCOME, dollarWords, scheduleWords, tokenWords } from './automation-words';
import { PermissionsField, type AddStep } from './AutomationPermissions';
import { AdvancedSettings } from './AutomationAdvanced';
import { RunConversation } from './RunConversation';

export type DetailsTab = 'settings' | 'runs';

const SERVICE_EVENTS = ['An email arrives in Gmail', 'A file appears in a folder', 'A page’s information changes', 'A bug report arrives'];

/** The most runs in one day: a few usual numbers, or type your own (the Step guard's control). */
const RUN_CAPS = [{ value: '', label: 'No limit' }, ...[5, 10, 20, 50, 100].map((n) => ({ value: String(n), label: `${n} runs` }))];

export function blankAutomation(start: ProposalContext['model'] = DEFAULT_AUTOMATION_MODEL): AutomationSummary {
  return {
    id: `job-new-${Date.now()}`, name: '', instruction: '',
    links: [], start: { kind: 'schedule', every: 'day', at: '9:00' },
    // WHY runsOn from the start: the name alone runs nothing; a new automation must be able to run as created.
    model: start.name, runsOn: start.runsOn, subscription: start.subscription, tools: [],
    whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new',
    unlisted: { sites: 'never', commands: 'never' },
    devices: [{ id: 'here', name: 'This computer', here: true, runs: true }],
    notify: { needs: true, news: true, fails: true }, limit: 5, enabled: true,
    usage: { dollars: 0, tokens: 0 },
  };
}

// WHY the app's own model picker (round 2 B-sub: "use the same model selector used on other
// surfaces"; A-sub: "the underlying engine for any automation should be easily interchangeable"):
// a job names a model, nothing else depends on which service runs it; changing it only changes
// how it is paid for, so only the Spending card follows. Design stage: the job keeps the label.
function choiceOf(model: string): ModelChoice | null {
  const alias = /^Claude (\w+)/.exec(model)?.[1]?.toLowerCase();
  return alias ? { runtime: 'claude', alias } : null;
}

/** What a job can be linked to: the person's own pages and projects. */
function useLinkable(): { group: string; items: AutomationLink[] }[] {
  const { pages } = usePages();
  const [projects, setProjects] = useState<AutomationLink[]>([]);
  useEffect(() => {
    let live = true;
    const list = (window as unknown as { claude?: { artifacts?: { listProjectsIndex?: () => Promise<{ ok?: boolean; projects?: { name: string; path: string }[] }> } } }).claude?.artifacts?.listProjectsIndex;
    void list?.().then((r) => { if (live && r?.ok && r.projects) setProjects(r.projects.map((p) => ({ kind: 'project' as const, id: p.path, name: p.name }))); })
      .catch(() => {}); // benign: the menu then offers pages only
    return () => { live = false; };
  }, []);
  return [
    { group: 'Pages', items: pages.filter((p) => p.home.kind !== 'builtin').map((p) => ({ kind: 'page' as const, id: p.id, name: p.name, icon: p.icon })) },
    { group: 'Projects', items: projects },
  ];
}

export function AutomationDetails({ job, isNew, tab, atEnd = false, openFirst = false, addStep = null, deleting = false, onTab, onClose, addMenuOpen, onAddMenu }: {
  job: AutomationSummary | null; isNew: boolean; tab: DetailsTab; atEnd?: boolean; openFirst?: boolean; onTab: (t: DetailsTab) => void; onClose: () => void;
  addMenuOpen: boolean; onAddMenu: (open: boolean) => void;
  /** Photo-only: the add-a-permission form, or the delete question, a picture opens on. */
  addStep?: AddStep; deleting?: boolean;
}) {
  const [draft, setDraft] = useState<AutomationSummary | null>(job);
  // WHY not while a save is in flight: the list that arrives then is from before the latest keystroke, and
  // copying it in took letters back out from under the person typing.
  const saving = useRef(0);
  useEffect(() => { if (saving.current === 0 || job?.id !== draft?.id) setDraft(job); }, [job]); // eslint-disable-line react-hooks/exhaustive-deps -- draft is the thing being protected
  const change = (patch: Partial<AutomationSummary>) => {
    if (!draft) return;
    const next = { ...draft, ...patch };
    setDraft(next);
    if (isNew) return;
    const b = automationsBridge();
    if (!b) return;
    saving.current++;
    void b.save(next).then((jobs) => { saving.current--; publishAutomations(jobs); }, (e) => { saving.current--; announceFailed('save your change', e); });
  };
  const { runs, failed: runsFailed, retry: reloadRuns } = useRuns(isNew ? null : job);
  const [opened, setOpened] = useState<AutomationRun | null>(null);
  const create = async () => {
    const b = automationsBridge();
    // A failure leaves the popup open: closing it would throw away everything typed.
    try { if (b && draft) publishAutomations(await b.save({ ...draft, name: draft.name.trim() || 'New automation' })); }
    catch (e) { announceFailed('create the automation', e); return; }
    onClose();
  };
  const remove = async () => {
    const b = automationsBridge();
    try { if (b && draft) publishAutomations(await b.remove(draft.id)); }
    catch (e) { announceFailed('delete the automation', e); return; }
    onClose();
  };
  return (
    <Dialog screen="automations/details" open={job !== null} onClose={onClose} size="wide" title={isNew ? 'New automation' : 'Automation details'}
      footer={isNew ? <Button variant="primary" size="footer" className="w-full" disabled={!draft?.instruction.trim()} onClick={() => void create()}>Create</Button> : undefined}>
      {draft && (
        <div className="flex flex-col gap-4" data-automation-details={draft.id}>
          <TopCard job={draft} isNew={isNew} onChange={change} />
          {!isNew && (
            // The Library's tab strip (round 2 B-details: "i still dont love … the settings/runs toggle").
            <SegmentedTabs variant="pill" value={tab} onChange={(t) => onTab(t as DetailsTab)}
              tabs={[{ id: 'settings', label: 'Settings' }, { id: 'runs', label: <>Runs {runs && <span className="text-fg-muted text-2xs">{runs.length}</span>}</> }]} />
          )}
          {tab === 'runs' && !isNew ? (runsFailed ? <ErrorState message="Couldn't load the runs." onRetry={reloadRuns} /> : <Runs runs={runs} onOpen={setOpened} />) : (
            <div className="grid gap-4 grid-cols-1 md:grid-cols-2 items-start">
              <div className="flex flex-col gap-4">
                <Group label="Instruction">
                  <Textarea rows={4} value={draft.instruction} placeholder="Check yesterday's spending and tell me if anything looks unusual." onChange={(e) => change({ instruction: e.target.value })} aria-label="Instruction" />
                </Group>
                <Group label="Schedule">
                  <StartField start={draft.start} onChange={(start) => change({ start, maxRunsPerDay: start.kind === 'schedule' ? undefined : draft.maxRunsPerDay === undefined ? 20 : draft.maxRunsPerDay })} />
                </Group>
                {/* WHY only for these (Destin, review deck Q-cap: "only … where it makes sense. a job set to only run every 12h
                    doesnt need a runs per day cap"): a schedule already says how often it runs; a button or an event can
                    fire any number of times. WHY its own box and the Step guard's control (round 4 D-cap: inside Schedule it
                    "looks like a sub-element of 'button text'"; "the number should be like a dropdown that also allows a
                    custom entry, there should be a precedent"): Assistant settings → Step guard is that precedent. */}
                {draft.start.kind !== 'schedule' && (
                  <Group label="Runs per day">
                    <TypeableSelect aria-label="Runs per day" options={RUN_CAPS} value={draft.maxRunsPerDay == null ? '' : String(draft.maxRunsPerDay)}
                      onCommit={(raw) => { if (raw === '') { change({ maxRunsPerDay: null }); return true; } if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) return false; change({ maxRunsPerDay: Number(raw) }); return true; }} />
                  </Group>
                )}
                <Group label="Permissions">
                  <PermissionsField tools={draft.tools} unlisted={draft.unlisted} onChange={(tools) => change({ tools })} onUnlisted={(unlisted) => change({ unlisted })} menuOpen={addMenuOpen} onMenu={onAddMenu} startStep={addStep} />
                </Group>
              </div>
              <div className="flex flex-col gap-4">
                {/* WHY links, not one page (plan deck Q-pagejobs / Q-deletepage: "an automation should be
                    something i can assign to any page/project, or multiple"): one box per link. */}
                <Group label="Linked to"><LinksField links={draft.links} onChange={(links) => change({ links })} /></Group>
                <Group label="Model">
                  <ModelPicker value={draft.runsOn ? (draft.runsOn.runtime === 'claude' ? { runtime: 'claude', alias: draft.runsOn.modelId } : draft.runsOn) : choiceOf(draft.model)} runsOn="host" emptyLabel={draft.model} triggerClassName=""
                    onSelect={(c, label) => {
                      if (c.runtime === 'antigravity') return; // automations do not run there, and the picker offers none
                      change({
                      model: label?.model ?? draft.model,
                      // WHY runsOn beside the name: the name is only what is shown; this is the model that really runs it.
                      runsOn: c.runtime === 'claude' ? { runtime: 'claude', modelId: c.alias } : { runtime: 'native', providerId: c.providerId, modelId: c.modelId },
                      subscription: c.runtime === 'claude' || /chatgpt/i.test(label?.provider ?? ''), limit: draft.limit ?? 5,
                    });
                    }} />
                </Group>
                {/* A new job on a plan has nothing used yet and no limit, so the card would say nothing. */}
                {!(isNew && draft.subscription) && <Group label={draft.subscription ? 'Usage' : 'Spending'}><SpendField job={draft} onLimit={(limit) => change({ limit })} /></Group>}
                <Group label="Runs on"><DevicesField devices={draft.devices} onChange={(devices) => change({ devices })} /></Group>
                {/* Last in the column, as the settings least often changed; how they look: AutomationAdvanced.tsx. */}
                <Group label="Advanced settings"><AdvancedSettings job={draft} onChange={change} openFirst={openFirst} /></Group>
                {atEnd && <ScrollHere />}
                {/* No Notifications card: plan deck Q-notify-menu — "all system notifications will be built
                    together later … current notification building should just be limited to the orange
                    light". The job keeps its notify field for that later work. */}
              </div>
              {!isNew && <div className="md:col-span-2"><DeleteRow name={draft.name} startOpen={deleting} onDelete={() => void remove()} /></div>}
            </div>
          )}
        </div>
      )}
      {opened && draft && <RunConversation job={draft} run={opened} onClose={() => setOpened(null)} />}
    </Dialog>
  );
}

/** The subject card (no label above it): name, its switch, the chip row, then a waiting run as the
 *  amber notice with its answer buttons inside, and Run now full width at the foot. */
function TopCard({ job, isNew, onChange }: { job: AutomationSummary; isNew: boolean; onChange: (p: Partial<AutomationSummary>) => void }) {
  // Plan deck S-answer: "allow/don't allow should let the user also include a note/steer for the
  // model … maybe require the steer as input for dont allow", so a refused run knows what to do
  // instead and doesn't just try again.
  const [note, setNote] = useState('');
  // WHY "Allow from now on" (plan-d Q-fromnow): the answer also turns that one permission to Always allowed for
  // this automation, so the same step never stops a later run.
  const answer = async (allow: boolean, fromNowOn = false) => {
    const b = automationsBridge();
    // A failure keeps the note, to be sent again.
    try { if (b) publishAutomations(await b.answer(job.id, allow, note.trim() || undefined, fromNowOn)); }
    catch (e) { announceFailed('send your answer', e); return; }
    setNote('');
  };
  const runNow = async () => {
    const b = automationsBridge();
    try { if (b) publishAutomations(await b.runNow(job.id)); }
    catch (e) { announceFailed('start the run', e); }
  };
  const stop = async () => {
    const b = automationsBridge();
    try { if (b) publishAutomations(await b.stop(job.id)); }
    catch (e) { announceFailed('stop the run', e); }
  };
  // With one going and no second allowed, Stop takes Run now's place.
  const onlyStop = job.going === true && job.overlap === 'skip-new';
  const blocked = whyNotNow(job);
  return (
    <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`}>
      <div className="flex items-start gap-3">
        <JobGlyph job={job} />
        <div className="min-w-0 flex-1 flex flex-col gap-1.5">
          {isNew
            ? <TextInput value={job.name} placeholder="Name" onChange={(e) => onChange({ name: e.target.value })} aria-label="Name" />
            : <div className="flex items-center gap-2"><span className="text-base font-semibold text-fg leading-snug break-words">{job.name}</span>{!job.enabled && <Pill>Paused</Pill>}</div>}
          <div className="flex min-w-0"><ChipRow>
            {job.links.map((l) => <Chip key={l.id}>{l.name}</Chip>)}
            <Chip>{scheduleWords(job.start)}</Chip>
            <Chip>{job.model}</Chip>
          </ChipRow></div>
        </div>
        {/* Round 2 B-new: no switch while creating — Create turns it on. */}
        {!isNew && <Tooltip text={job.enabled ? 'Pause' : 'Turn on'} placement="bottom">
          <span><Toggle checked={job.enabled} onChange={(on) => onChange({ enabled: on })} aria-label={job.enabled ? 'Pause' : 'Turn on'} /></span>
        </Tooltip>}
      </div>
      {job.waiting && (
        <Callout tone="warning" actionsPlacement="below"
          actions={<>
            <Tooltip text={note.trim() ? '' : 'Say what to do instead'} placement="bottom">
              <span className="inline-flex"><Button variant="secondary" size="sm" disabled={!note.trim()} onClick={() => void answer(false)}>Don&rsquo;t allow</Button></span>
            </Tooltip>
            {job.waiting.toolId && <Button variant="secondary" size="sm" onClick={() => void answer(true, true)}>Allow from now on</Button>}
            <Button variant="primary" size="sm" onClick={() => void answer(true)}>Allow</Button>
          </>}>
          <div className="flex flex-col gap-2">
            <span>{job.waiting.action}</span>
            {job.waiting.detail && <div className={`${CARD_LEVEL_2} px-3 py-2 text-xs text-fg-2 whitespace-pre-wrap select-text`}>{job.waiting.detail}</div>}
            <Textarea rows={2} value={note} placeholder="Note for the assistant (needed for Don't allow)" onChange={(e) => setNote(e.target.value)} aria-label="Note for the assistant" />
          </div>
        </Callout>
      )}
      {/* WHY the reason inside the greyed button (the daily limit, review deck Q-cap): the same treatment as a page's
          "Finish on your computer" button (page-connections.tsx) — the one control where Run now would be says why it
          can't. One rule for every start: the popup's Run now counts toward the limit like a page's button does, and
          the number to raise is in Runs per day, in this same popup. */}
      {/* Guide "Buttons": while something runs, its Stop is the main action. While it waits for an answer,
          Allow is: a second filled button there invited stopping the run by mistake. */}
      {!isNew && job.going && <Button variant={job.waiting ? 'secondary' : 'primary'} className="w-full" onClick={() => void stop()}>Stop</Button>}
      {!isNew && !onlyStop && (blocked ? (
        <Button variant="secondary" disabled className="w-full h-auto" data-run-limit-reached>
          <span className="flex flex-col items-center gap-0.5 py-1 whitespace-normal text-center">
            <span>{blocked[0]}</span>
            <span className="text-2xs opacity-80">{blocked[1]}</span>
          </span>
        </Button>
      ) : <Button variant="secondary" className="w-full" onClick={() => void runNow()}>Run now</Button>)}
    </div>
  );
}

/** Why Run now would do nothing right now, as the greyed button's two lines; null = it can run.
 *  The same limits the runner applies (automation-runner.ts start): a press that does nothing at all
 *  looked like a broken button. */
function whyNotNow(job: AutomationSummary): [string, string] | null {
  if (job.maxRunsPerDay != null && (job.runsToday ?? 0) >= job.maxRunsPerDay) return ['Daily limit reached', `${job.runsToday} of ${job.maxRunsPerDay} runs today. It can run again tomorrow.`];
  if (!job.subscription && job.limit != null && job.usage.dollars >= job.limit) return ['Monthly limit reached', `${dollarWords(job.usage.dollars)} of ${dollarWords(job.limit)} used.`];
  return null;
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <SectionLabel>{label}</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>{children}</div>
    </section>
  );
}

/** Delete, at the foot of the settings (Destin, review deck S-delete). The question opens in place, in the
 *  red-edged box a destructive step gets, and names what goes with it. */
function DeleteRow({ name, startOpen, onDelete }: { name: string; startOpen: boolean; onDelete: () => void }) {
  const [asking, setAsking] = useState(startOpen);
  const ref = React.useRef<HTMLDivElement>(null);
  // WHY on every open, not only the photo's (UX review U2): the question is taller than the button it replaces,
  // so it opened below the visible part of the popup and the press looked like it did nothing.
  useEffect(() => { if (asking) ref.current?.scrollIntoView?.({ block: 'end' }); }, [asking]);
  if (!asking) return <div ref={ref} className="flex justify-end"><Button variant="danger-outline" size="sm" onClick={() => setAsking(true)}>Delete automation</Button></div>;
  return (
    <div ref={ref}><Callout tone="danger" actionsPlacement="below" data-automation-delete
      actions={<><Button variant="secondary" size="sm" onClick={() => setAsking(false)}>Keep it</Button><Button variant="danger" size="sm" onClick={onDelete}>Delete</Button></>}>
      Delete &ldquo;{name}&rdquo;? Its settings and its saved runs are removed. This can&rsquo;t be undone.
    </Callout></div>
  );
}

/** A named field: the name above the control (guide "Text and numbers"). */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex flex-col gap-1"><div className="text-xs text-fg-2">{label}</div>{children}</div>;
}

function StartField({ start, onChange }: { start: AutomationStart; onChange: (s: AutomationStart) => void }) {
  return (<>
    <SegmentedTabs variant="nested" value={start.kind}
      onChange={(k) => onChange(k === 'schedule' ? { kind: 'schedule', every: 'day', at: '9:00' } : k === 'event' ? { kind: 'event', event: 'An email arrives in Gmail' } : { kind: 'button', label: 'Run' })}
      tabs={[{ id: 'schedule', label: 'Time' }, { id: 'event', label: 'Event' }, { id: 'button', label: 'Button' }]} />
    {start.kind === 'schedule' && (
      <div className="flex items-center gap-2">
        <Select className="flex-1" value={start.every === 'hour' && (start.hours ?? 1) > 1 ? 'hours' : start.every}
          onChange={(v) => onChange(v === 'hours' ? { kind: 'schedule', every: 'hour', hours: 3 } : { kind: 'schedule', every: v as 'hour' | 'day' | 'weekday' | 'week', at: start.at ?? '9:00', day: start.day })}
          options={[{ value: 'hour', label: 'Hourly' }, { value: 'hours', label: 'Every 3 hours' }, { value: 'day', label: 'Daily' }, { value: 'weekday', label: 'Weekdays' }, { value: 'week', label: 'Weekly' }]} />
        {start.every === 'week' && (
          <Select className="w-32" value={start.day ?? 'Monday'} onChange={(day) => onChange({ ...start, day })}
            options={['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((d) => ({ value: d, label: d }))} />
        )}
        {start.every !== 'hour' && <TimeInput className="w-24" at={start.at ?? ''} onTime={(at) => onChange({ ...start, at })} label="Time" />}
      </div>
    )}
    {start.kind === 'event' && (<>
      {/* A page's own event (its name is the page's choice) stays in the list, or the box read empty. */}
      <Select value={start.event} onChange={(event) => onChange({ kind: 'event', event })}
        options={[...new Set([...SERVICE_EVENTS, start.event])].map((v) => ({ value: v, label: v }))} />
      {/* WHY said: these wait for the service connections (step 5); nothing raises them, and silence read as broken. */}
      {SERVICE_EVENTS.includes(start.event) && <Callout tone="warning" compact>Not available yet: it only runs when you press Run now.</Callout>}
    </>)}
    {start.kind === 'button' && (
      <Field label="Button text"><TextInput value={start.label} onChange={(e) => onChange({ kind: 'button', label: e.target.value })} aria-label="Button text" /></Field>
    )}
  </>);
}

/** One box per link (one container per thing), each with Remove; Add a link lists pages and projects. */
function LinksField({ links, onChange }: { links: AutomationLink[]; onChange: (l: AutomationLink[]) => void }) {
  const [open, setOpen] = useState(false);
  const free = useLinkable().map((g) => ({ ...g, items: g.items.filter((i) => !links.some((l) => l.id === i.id)) })).filter((g) => g.items.length > 0);
  return (<>
    {links.length === 0 && <div className="text-xs text-fg-muted">Not linked</div>}
    {links.map((l) => (
      <div key={l.id} className={`${CARD_LEVEL_2} flex items-center gap-2 px-3 py-2`} data-automation-link={l.id}>
        {l.icon && <PageGlyph icon={l.icon} className="w-4 h-4 text-fg-2 shrink-0" />}
        <div className="min-w-0 flex-1">
          <div className="text-sm text-fg truncate">{l.name}</div>
          <div className="text-2xs text-fg-muted">{l.kind === 'page' ? 'Page' : 'Project'}</div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => onChange(links.filter((x) => x.id !== l.id))} aria-label={`Unlink ${l.name}`}>Unlink</Button>
      </div>
    ))}
    {free.length > 0 && (
      <Menu open={open} onOpenChange={setOpen} label="Link to a page or project" className="min-w-60"
        trigger={<Button variant="secondary" className="w-full" onClick={() => setOpen((o) => !o)}>Link to a page or project</Button>}>
        {free.map((g) => (
          <React.Fragment key={g.group}>
            <MenuNote><span className="text-2xs text-fg-muted">{g.group}</span></MenuNote>
            {g.items.map((i) => <MenuItem key={i.id} onSelect={() => onChange([...links, i])}>{i.name}</MenuItem>)}
          </React.Fragment>
        ))}
      </Menu>
    )}
  </>);
}

/** Plan deck Q-devices: every synced device lists the job, each with its own switch; two on at
 *  once is allowed, with the warning that it may run twice. */
function DevicesField({ devices, onChange }: { devices: AutomationDevice[]; onChange: (d: AutomationDevice[]) => void }) {
  const on = devices.filter((d) => d.runs).length;
  return (<>
    {devices.map((d) => (
      <SettingRow key={d.id} variant="item" title={d.here && d.name !== 'This computer' ? `${d.name} (this one)` : d.name}
        control={<Toggle checked={d.runs} onChange={(v) => onChange(devices.map((x) => (x.id === d.id ? { ...x, runs: v } : x)))} aria-label={`Runs on ${d.name}`} />} />
    ))}
    {on > 1 && <Callout tone="warning" compact>On for {on} devices, so it may run on each of them.</Callout>}
    {on === 0 && <Callout tone="warning" compact>Off on every device, so it won&rsquo;t run.</Callout>}
  </>);
}

/** Photo-only (`#lower`): mounted after the last settings, it brings them into view once the
 *  popup has drawn (the settings sit below the fold). */
function ScrollHere() {
  const ref = React.useRef<HTMLDivElement>(null);
  useEffect(() => { const id = requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'end' })); return () => cancelAnimationFrame(id); }, []);
  return <div ref={ref} />;
}

function SpendField({ job, onLimit }: { job: AutomationSummary; onLimit: (n: number) => void }) {
  // A subscription run costs nothing extra, so it has no money limit; its use is still counted.
  if (job.subscription) return <div className="text-sm text-fg">{tokenWords(job.usage.tokens)} <span className="text-xs text-fg-muted">this month</span></div>;
  const limit = job.limit ?? 5;
  // One setting row (round 2 B-details: "i still dont love the styling of the spending limit box"):
  // the limit at the right, what's used under the title.
  return (
    <SettingRow variant="item" title="Monthly limit" description={`${dollarWords(job.usage.dollars)} used`}
      control={<div className="flex items-center gap-1"><span className="text-xs text-fg-2">$</span>
        <LimitInput className="w-16" limit={limit} onLimit={onLimit} /></div>} />
  );
}

/** The open automation's runs, read again whenever its latest run changes (the popup stays open while runs
 *  start, wait and end). null = not read yet, or nothing to read for. */
function useRuns(job: AutomationSummary | null): { runs: AutomationRun[] | null; failed: boolean; retry: () => void } {
  const [read, setRead] = useState<{ id: string; runs: AutomationRun[] | null } | null>(null);
  const [asked, setAsked] = useState(0);
  const id = job?.id;
  const stamp = job && [job.lastRun?.id, job.lastRun?.outcome, job.lastRun?.tokens, job.waiting?.toolId, job.waiting?.action].join('|');
  useEffect(() => {
    if (id === undefined) return;
    let live = true;
    const b = automationsBridge();
    void (b ? b.runs(id) : Promise.resolve([])).then(
      (runs) => { if (live) setRead({ id, runs }); },
      // A failed re-read keeps the runs already shown.
      (e) => { console.warn('[automations] runs not read:', e); if (live) setRead((was) => (was?.id === id && was.runs ? was : { id, runs: null })); },
    );
    return () => { live = false; };
  }, [id, stamp, asked]);
  const mine = read && read.id === id ? read : null;
  return { runs: mine?.runs ?? null, failed: !!mine && mine.runs === null, retry: () => { setRead(null); setAsked((n) => n + 1); } };
}

function Runs({ runs, onOpen }: { runs: AutomationRun[] | null; onOpen: (r: AutomationRun) => void }) {
  if (runs === null) return <LoadingState what="runs" variant="inline" />;
  if (runs.length === 0) return <div className="text-xs text-fg-muted">No runs yet.</div>;
  return (
    // One box per run (A-runs: "each day should probably be its own clearly divided subcard").
    <div className="flex flex-col gap-2">
      {runs.map((r, i) => (
        <div key={r.id} className={`${CARD_LEVEL_1} p-3 flex flex-col gap-1.5`} data-automation-run={r.id}>
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-fg">{r.when}</span>
            <Pill tone={OUTCOME[r.outcome].tone}>{OUTCOME[r.outcome].word}</Pill>
            <div className="flex-1" />
            {r.tokens > 0 && <span className="text-2xs text-fg-muted">{r.dollars !== undefined ? `${dollarWords(r.dollars)} · ` : ''}{tokenWords(r.tokens)}</span>}
          </div>
          {/* The summary and its one action share a line (guide "Buttons": text left, buttons right). */}
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1 text-xs text-fg-2">{r.summary}</div>
            {r.tokens > 0 && <Button variant="secondary" size="sm" className="shrink-0" onClick={() => onOpen(r)}>Open conversation</Button>}
          </div>
          {/* The newest run only (they are listed newest first): an older one's trouble may be long fixed. */}
          {i === 0 && r.summary === CLAUDE_CODE_OUTDATED && <UpdateClaudeCode />}
          {r.skipped?.map((s) => <Callout key={s} tone="warning" compact>{s}</Callout>)}
        </div>
      ))}
    </div>
  );
}

/** The fix for a run an older Claude Code could not do: the installer the Claude card uses brings it up to date. */
function UpdateClaudeCode() {
  const [finished, setFinished] = useState(false);
  const { installing, error, install } = useClaudeInstall(() => setFinished(true));
  if (error) return <ErrorState variant="inline" message={error.message} details={error.details} onRetry={() => void install()} />;
  if (finished) return <div className="text-xs text-fg-muted">Update finished. Run this automation again to check it.</div>;
  return <Button size="sm" className="self-end" disabled={installing} onClick={() => void install()}>{installing ? 'Updating…' : 'Update Claude Code'}</Button>;
}

/** What starts the job, as its icon: a clock, a bolt for an event, the page's own glyph for a button. */
export function JobGlyph({ job }: { job: AutomationSummary }) {
  const page = job.links.find((l) => l.kind === 'page' && l.icon);
  const icon = job.start.kind === 'button' && page?.icon ? page.icon : job.start.kind === 'event' ? 'automation' : 'timer';
  return (
    <span aria-hidden="true" className="shrink-0 w-9 h-9 rounded-md bg-inset border border-edge-dim flex items-center justify-center text-fg-2">
      <PageGlyph icon={icon} className="w-5 h-5" />
    </span>
  );
}
