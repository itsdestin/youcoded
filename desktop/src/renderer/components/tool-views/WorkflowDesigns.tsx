// WorkflowDesigns.tsx — ROUGH DESIGN CANDIDATES, workbench only (2026-12-06).
//
// WHY this file exists: Destin decides how a running Claude Code workflow looks from drawings
// of the real app, never from words (feature-flow). These are the candidates photographed for
// the design deck (docs/active/design/2026-12-04-cc-workflows-messaging): three ways to show a
// running workflow in its chat card, three places for it in the status bar, two approval
// cards. They draw fixed demo data and are reached only through workbench-only URL switches
// (`?wfDesign=`, `?wfChip=`, `?wfApprove=`), so the app itself never shows them. The chosen
// design is rebuilt on real data and this file is deleted before anything merges.
import React, { useState } from 'react';
import { isWorkbenchMode } from '../../workbench-mode';
import { Button, Dialog, Pill, ProgressBar, SectionLabel, Select, SettingRow } from '../ui';
import BrailleSpinner from '../BrailleSpinner';
import { CheckIcon, ChevronIcon } from '../Icons';
import { useScreenOpen } from '../../shoot-mode';

type HelperStatus = 'done' | 'running' | 'waiting';
interface DemoHelper { label: string; task: string; status: HelperStatus; secs?: number; last?: string; recent?: string[] }
interface DemoStep { title: string; helpers: DemoHelper[] }

const DEMO: { name: string; description: string; steps: DemoStep[] } = {
  name: 'release-checks',
  description: 'Release checks: build, tests and a review',
  steps: [
    {
      title: 'Check',
      helpers: [
        { label: 'build', task: 'Build the installer', status: 'done', secs: 94, last: 'Installer built (212 MB).' },
        {
          label: 'tests', task: 'Run the full test suite', status: 'running', secs: 131, last: 'Running the tests: 3,104 of 5,216',
          recent: ['Read package.json', 'Ran npm ci', 'Running the tests: 3,104 of 5,216'],
        },
      ],
    },
    { title: 'Review', helpers: [{ label: 'review', task: 'Review the release notes', status: 'waiting' }] },
  ],
};

function param(name: string): string | null {
  if (!isWorkbenchMode()) return null;
  return new URLSearchParams(location.search).get(name);
}
const workflowDesign = () => param('wfDesign');
export const workflowChipDesign = () => param('wfChip');
export const workflowApproveDesign = () => param('wfApprove');

const allHelpers = DEMO.steps.flatMap((s) => s.helpers);
const doneCount = allHelpers.filter((h) => h.status === 'done').length;
const runningCount = allHelpers.filter((h) => h.status === 'running').length;
const fmt = (s?: number) => (s == null ? '' : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);

function Glyph({ status }: { status: HelperStatus }) {
  if (status === 'running') return <BrailleSpinner size="xs" />;
  if (status === 'done') return <CheckIcon className="w-3.5 h-3.5 text-fg-dim" />;
  return <span className="inline-block w-3.5 h-3.5 rounded-full border border-edge" aria-hidden />;
}

function stepState(step: DemoStep): HelperStatus {
  if (step.helpers.every((h) => h.status === 'done')) return 'done';
  if (step.helpers.some((h) => h.status !== 'waiting')) return 'running';
  return 'waiting';
}

function StepPill({ state }: { state: HelperStatus }) {
  if (state === 'running') return <Pill tone="ok" className="gap-1"><BrailleSpinner size="xs" />Working</Pill>;
  if (state === 'done') return <Pill tone="neutral" className="gap-1"><CheckIcon className="w-3 h-3" />Done</Pill>;
  return <Pill tone="neutral">Waiting</Pill>;
}

/** Design A — the steps in order, every helper a row under its step (the old Plans card's shape). */
function StepsList({ showStop = true }: { showStop?: boolean }) {
  return (
    <div className="space-y-3">
      {DEMO.steps.map((step, i) => (
        <div key={step.title} className="space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-fg-2">{i + 1}. {step.title}</span>
            <StepPill state={stepState(step)} />
          </div>
          {step.helpers.map((h) => (
            <div key={h.label} className="flex items-start gap-2 pl-3">
              <span className="mt-0.5"><Glyph status={h.status} /></span>
              <div className="min-w-0 flex-1">
                <div className="text-sm text-fg"><span className="font-medium">{h.label}</span><span className="text-fg-dim"> · {h.task}</span></div>
                {h.last && <div className="text-xs text-fg-muted truncate">{h.last}</div>}
              </div>
              {h.secs != null && <span className="text-xs text-fg-muted shrink-0">{fmt(h.secs)}</span>}
            </div>
          ))}
        </div>
      ))}
      {showStop && <div className="flex justify-end"><Button variant="danger-outline" size="sm">Stop the workflow</Button></div>}
    </div>
  );
}

/** Design B — one progress line; the steps fold away behind "Show the steps". */
function Compact() {
  const [open, setOpen] = useState(false);
  const pct = (doneCount / allHelpers.length) * 100;
  const current = DEMO.steps.findIndex((s) => stepState(s) !== 'done');
  return (
    <div className="space-y-2">
      <div className="text-sm text-fg-dim">{DEMO.description}</div>
      <div className="text-xs text-fg-2">Step {current + 1} of {DEMO.steps.length}: {DEMO.steps[current].title} · {doneCount} of {allHelpers.length} helpers finished</div>
      <ProgressBar percent={pct} aria-label="Workflow progress" />
      {allHelpers.filter((h) => h.status === 'running').map((h) => (
        <div key={h.label} className="flex items-center gap-2 text-xs text-fg-muted"><BrailleSpinner size="xs" /><span className="text-fg-2">{h.label}</span> {h.last}</div>
      ))}
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => setOpen((v) => !v)}>{open ? 'Hide the steps' : 'Show the steps'}</Button>
        <span className="flex-1" />
        <Button variant="danger-outline" size="sm">Stop</Button>
      </div>
      {open && <StepsList showStop={false} />}
    </div>
  );
}

/** One helper as a fold that opens on what it has been doing, like a subagent card. */
function HelperFold({ h }: { h: DemoHelper }) {
  const [open, setOpen] = useState(h.status === 'running');
  return (
    <div className="border border-edge rounded-lg overflow-hidden">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-inset/50">
        <Glyph status={h.status} />
        <span className="text-xs font-medium text-fg-2">{h.label}</span>
        <span className="text-xs text-fg-dim truncate">· {h.task}</span>
        <span className="ml-auto text-xs text-fg-muted">{h.status === 'waiting' ? 'Waiting' : fmt(h.secs)}</span>
        <ChevronIcon className="w-3.5 h-3.5 shrink-0 text-fg-muted" expanded={open} />
      </button>
      {open && (
        <div className="px-3 py-2 border-t border-edge space-y-1 text-xs text-fg-dim">
          {(h.recent ?? (h.last ? [h.last] : ['Starts when the step before it finishes.'])).map((r) => <div key={r}>{r}</div>)}
          {h.status === 'running' && <div className="pt-1"><Button variant="ghost" size="sm">Stop this helper</Button></div>}
        </div>
      )}
    </div>
  );
}

/** Design C — each step a heading, each helper its own fold you open like a subagent's card. */
function HelperCards() {
  return (
    <div className="space-y-3">
      <div className="text-sm text-fg-dim">{DEMO.description}</div>
      {DEMO.steps.map((step, i) => (
        <section key={step.title} className="space-y-1.5">
          <div className="flex items-center gap-2"><SectionLabel>{`Step ${i + 1}: ${step.title}`}</SectionLabel></div>
          {step.helpers.map((h) => <HelperFold key={h.label} h={h} />)}
        </section>
      ))}
      <div className="flex justify-end"><Button variant="danger-outline" size="sm">Stop the workflow</Button></div>
    </div>
  );
}

/** The chat card body for a design name, or null when no design is asked for. */
export function WorkflowDesignBody(): React.ReactElement | null {
  const approve = workflowApproveDesign();
  if (approve === 'full') {
    return (
      <div className="space-y-2">
        <div className="text-sm text-fg-2">Claude wants to run a workflow: {allHelpers.length} helpers in {DEMO.steps.length} steps.</div>
        <div className="text-sm text-fg-dim">{DEMO.description}</div>
        {DEMO.steps.map((step, i) => (
          <div key={step.title} className="space-y-1">
            <div className="text-xs font-medium text-fg-2">{i + 1}. {step.title}{step.helpers.length > 1 ? ' — at the same time' : ''}</div>
            {step.helpers.map((h) => <div key={h.label} className="pl-3 text-sm text-fg-dim"><span className="text-fg">{h.label}</span> · {h.task}</div>)}
          </div>
        ))}
      </div>
    );
  }
  if (approve === 'short') {
    return <ApproveShort />;
  }
  const d = workflowDesign();
  if (d === 'steps') return <div className="space-y-2"><div className="text-sm text-fg-dim">{DEMO.description}</div><StepsList /></div>;
  if (d === 'compact') return <Compact />;
  if (d === 'cards') return <HelperCards />;
  return null;
}

function ApproveShort() {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <div className="text-sm text-fg-2">Claude wants to run a workflow: {allHelpers.length} helpers in {DEMO.steps.length} steps.</div>
      <div className="text-sm text-fg-dim">{DEMO.description}</div>
      <Button variant="ghost" size="sm" onClick={() => setOpen((v) => !v)}>{open ? 'Hide the steps' : 'See the steps'}</Button>
      {open && <StepsList showStop={false} />}
    </div>
  );
}

/** Status-bar candidates: `inside` the Subagents chip, its `own` chip, or `none` (chat only). */
export function WorkflowChipDesign() {
  const which = workflowChipDesign();
  const [open, setOpen] = useState(false);
  // shoot opens the popup by its screen name, as it does the real Subagents chip.
  // Literal names: the screen-list test reads registrations from the source text.
  useScreenOpen('chat/wf-chip-inside', () => { if (which === 'inside') setOpen(true); });
  useScreenOpen('chat/wf-chip-own', () => { if (which === 'own') setOpen(true); });
  if (which !== 'inside' && which !== 'own') return null;
  const label = which === 'inside' ? `${runningCount + 1} Subagents` : `Workflow · step 1 of ${DEMO.steps.length}`;
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm border cursor-pointer hover:brightness-125 transition-colors"
        style={{ backgroundColor: 'var(--inset)', color: 'var(--fg-muted)', borderColor: 'var(--edge-dim)' }}
        aria-label={label}
      >
        <BrailleSpinner size="xs" /><span>{label}</span>
      </button>
      {open && (
        <Dialog
          screen={`chat/wf-chip-${which}`}
          open
          title={which === 'inside' ? 'Subagents' : 'Workflow'}
          subtitle={which === 'inside' ? `${runningCount + 1} working` : `${DEMO.description} · ${doneCount} of ${allHelpers.length} helpers finished`}
          onClose={() => setOpen(false)}
          size="document"
        >
          {which === 'inside' ? (
            <div className="space-y-4">
              <section className="space-y-2">
                <div className="px-1 pt-1 pb-1.5"><SectionLabel>Working</SectionLabel></div>
                <div className="rounded-lg border border-edge px-4 py-3">
                  <div className="flex items-center gap-2"><span className="text-sm font-medium text-fg">Find why the release build is flaky</span><span className="text-xs text-fg-muted">· Explore</span><span className="flex-1" /><Pill tone="ok" className="gap-1"><BrailleSpinner size="xs" />Working</Pill></div>
                </div>
              </section>
              <section className="space-y-2">
                <div className="px-1 pt-1 pb-1.5"><SectionLabel>{`Workflow: ${DEMO.description}`}</SectionLabel></div>
                <div className="rounded-lg border border-edge px-4 py-3"><StepsList /></div>
              </section>
            </div>
          ) : (
            <StepsList />
          )}
        </Dialog>
      )}
    </>
  );
}

// --- Cross-session messages (same deck, same rules: workbench-only candidates) ---------------------------

export const messagesDesign = () => param('msgDesign');

/** Candidate: the setting for messages from your other sessions (Claude Code's crossSessionInbound). */
export function SessionMessagesSettingDesign() {
  const [value, setValue] = useState('default');
  if (!messagesDesign()) return null;
  return (
    <section>
      <SettingRow
        variant="item"
        title="Messages from your other sessions"
        description="When one of your Claude Code sessions sends this one a message. Asking keeps a session that skips permissions from directing one that asks."
        control={
          <Select
            aria-label="Messages from your other sessions"
            className="w-60 shrink-0"
            value={value}
            onChange={setValue}
            options={[
              { value: 'default', label: 'Ask when their settings differ' },
              { value: 'hold', label: 'Always ask me' },
              { value: 'accept', label: 'Always deliver' },
              { value: 'refuse', label: 'Never accept' },
            ]}
          />
        }
      />
    </section>
  );
}

/** Candidate: your title for a Claude Code session code, and what became of a message sent to it. */
const DEMO_TITLES: Record<string, string> = { 'youcoded-dev-eb': 'Mesh build', 'youcoded-dev-6d': 'Store pages', 'youcoded-dev-41': 'Release notes' };
const DEMO_DELIVERY: Record<string, string> = {
  'youcoded-dev-eb': 'waiting for your OK in that session',
  'youcoded-dev-6d': 'delivered',
  'youcoded-dev-41': 'declined in that session',
};
export function sessionMessageDesign(to: string): { name: string; state?: string } | null {
  if (!messagesDesign()) return null;
  const code = to.replace(/\s*\[[0-9a-f]+\]$/, '');
  return { name: DEMO_TITLES[code] ?? code, state: DEMO_DELIVERY[code] };
}
