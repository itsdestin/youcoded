// "Check this automation" — what you see after asking for one in chat ("every morning, check my
// spending"). Pages-finish step 4, design stage.
//
// WHY a check before anything runs (Q-make: "with chat and/or a full builder view"; the deck's
// recommended "ask, then check"): a job set up only by talking would get its permissions without
// you ever seeing a switch. So the assistant drafts it, and this popup shows every part, with the
// two parts that matter most open for editing right here: what it may do (each its own switch)
// and the spending limit, already filled at $5 (Q-limit note: "default to 5 with a changeable
// popup"). Everything else opens the full builder.
//
// Shape: an action popup that also edits (guide "Popups and side panels"): its editing cards are
// open when it opens, nothing it edits is saved until Turn on, and the ✕ leaves everything as it
// was. Its buttons act on the whole popup, so they sit on the pinned footer line.
import React, { useEffect, useState } from 'react';
import type { AutomationSummary } from '../../../shared/automation-types';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Chip, SectionLabel, SegmentedTabs } from '../ui';
import { Dialog } from '../ui/Dialog';
import { useScreenOpen } from '../../shoot-mode';
import { automationsBridge, publishAutomations } from './use-automations';
import { scheduleWords, startWords } from './automation-words';
import { announce, announceFailed } from '../../utils/announce';
import { hostDrafts, rememberDraft, storedDraft } from './chat-drafts';
import { JobGlyph } from './AutomationDetails';
import { NO_CONNECTED_SERVICES } from './AutomationPermissions';
import { LimitInput } from './CheckedInput';

/** The draft the assistant hands over in the workbench: the morning money check, before it is on. */
function sampleDraft(): AutomationSummary {
  return {
    id: 'job-draft', name: 'Morning money check',
    instruction: 'Look at yesterday’s spending on the Money page. If anything looks unusual, write a short note at the top and tell me.',
    links: [{ kind: 'page', id: 'page-money', name: 'Money', icon: 'money' }],
    start: { kind: 'schedule', every: 'day', at: '7:00' }, model: 'GPT-5 mini', subscription: false,
    tools: [
      { id: 'd-read', label: 'Read this page’s information', source: 'Money', mode: 'allow' },
      { id: 'd-note', label: 'Write a note on this page', source: 'Money', mode: 'allow' },
    ],
    whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new',
    unlisted: { sites: 'never', commands: 'never' }, devices: [{ id: 'here', name: 'This computer', here: true, runs: true }],
    notify: { needs: true, news: true, fails: true }, limit: 5, enabled: false, usage: { dollars: 0, tokens: 0 },
  };
}

// WHY memo: it is mounted always and shown only while a draft is open, so the shell's redraws
// (a session switch) must not rebuild it closed (performance rule 2; busy-app render budget).
export const AutomationCheckDialog = React.memo(function AutomationCheckDialog({ onOpenBuilder, onOpenJob }: {
  onOpenBuilder?: (job: AutomationSummary) => void;
  onOpenJob?: (jobId: string) => void;
}) {
  const [draft, setDraft] = useState<AutomationSummary | null>(null);
  useScreenOpen('chat/automation-check', () => setDraft(sampleDraft()));
  // The assistant proposed one in a chat (main/automations/propose.ts): show it. Nothing is saved until Turn on.
  // Every change is kept, so closing loses nothing: the chat's button brings it back.
  const change = (d: AutomationSummary) => { rememberDraft(d); setDraft(d); };
  useEffect(() => automationsBridge()?.onProposed?.((proposed) => {
    // The same step reported again keeps what was changed in the popup.
    const held = storedDraft(proposed.id);
    if (!held) rememberDraft(proposed);
    setDraft(held ?? proposed);
  }), []);
  useEffect(() => hostDrafts((ask) => { if (ask.kind === 'check') setDraft(ask.draft); else onOpenJob?.(ask.jobId); }), [onOpenJob]);
  const close = () => setDraft(null);
  const turnOn = async () => {
    if (!draft) return;
    const b = automationsBridge();
    // A failure leaves the draft on screen: it exists nowhere else.
    try {
      if (b) {
        publishAutomations(await b.save({ ...draft, enabled: true }));
        announce(`Turned on: ${draft.name}, ${scheduleWords(draft.start)}`, { durationMs: 8000, action: { label: 'Open', onClick: () => onOpenJob?.(draft.id) } });
      }
    } catch (e) { announceFailed('turn on the automation', e); return; }
    close();
  };
  return (
    <Dialog screen="chat/automation-check" open={draft !== null} onClose={close} size="panel" title="Check this automation"
      footer={draft && (
        <div className="flex flex-col gap-2">
          <Button variant="primary" size="footer" className="w-full" onClick={() => void turnOn()}>Turn on</Button>
          <Button variant="secondary" size="footer" className="w-full" onClick={() => { onOpenBuilder?.(draft); close(); }}>Edit all settings</Button>
        </div>
      )}>
      {draft && <CheckBody draft={draft} onChange={change} />}
    </Dialog>
  );
});

function CheckBody({ draft, onChange }: { draft: AutomationSummary; onChange: (d: AutomationSummary) => void }) {
  return (
    <div className="flex flex-col gap-4">
      {/* The subject card, no label (guide: the popup's own subject). */}
      <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
        <div className="flex items-start gap-3">
          <JobGlyph job={draft} />
          <div className="min-w-0 flex-1 flex flex-col gap-1.5">
            <div className="text-base font-semibold text-fg leading-snug">{draft.name}</div>
            <div className="flex items-center gap-1.5 overflow-x-auto scroll-mask-x">
              {draft.links.map((l) => <Chip key={l.id}>{l.name}</Chip>)}
              <Chip>{startWords(draft.start)}</Chip>
              <Chip>{draft.model}</Chip>
            </div>
          </div>
        </div>
        <div className="text-xs text-fg-2 leading-relaxed">{draft.instruction}</div>
      </div>

      {/* Directly under what the job is: Turn on is pinned, so a choice below the fold could be missed. */}
      <section className="flex flex-col gap-2">
        <SectionLabel>Permissions</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
          <div className={`${CARD_LEVEL_2} flex flex-col py-1`}>
            {draft.tools.map((t) => (
              // Stacked: the popup is narrow (420px), and a name cut to "Read this …" hides what is being allowed.
              <div key={t.id} className="flex flex-col gap-1.5 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-sm text-fg truncate">{t.label}</div>
                  {/* WHY the command, folder or site itself, wrapped and never cut: it is what is being allowed. */}
                  <div className={`text-2xs text-fg-muted break-all${t.kind === 'command' ? ' font-mono' : ''}`}>{t.exact ?? t.source}</div>
                </div>
                <SegmentedTabs variant="nested" value={t.mode}
                  onChange={(m) => onChange({ ...draft, tools: draft.tools.map((x) => (x.id === t.id ? { ...x, mode: m as 'allow' | 'ask' } : x)) })}
                  tabs={[{ id: 'allow', label: 'Allow' }, { id: 'ask', label: 'Ask' }]} />
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* A model on a subscription has no money limit, so there is nothing to set. */}
      {!draft.subscription && <section className="flex flex-col gap-2">
        <SectionLabel>Spending limit</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
          <div className="flex items-center gap-2">
            <span className="text-sm text-fg-2">$</span>
            <LimitInput className="w-24" limit={draft.limit ?? 5} onLimit={(limit) => onChange({ ...draft, limit })} />
            <span className="text-xs text-fg-muted">a month</span>
          </div>
        </div>
      </section>}

      {/* Said before Turn on, so a reminder is not expected to ring (notifications are not built yet). */}
      <p className="text-xs text-fg-muted leading-relaxed">It can’t send you a notification yet. It runs only while YouCoded is open and the computer is on. What each run did is listed under Pages, Automations.</p>
      <p className="text-xs text-fg-muted leading-relaxed">{NO_CONNECTED_SERVICES}</p>
    </div>
  );
}
