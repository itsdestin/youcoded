import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Menu, MenuItem, TextInput } from './ui';
import MarkdownContent from './MarkdownContent';
import { AskButton, AskFrame } from './ask-card/AskCard';
import { useAskQueuePlace } from './ask-card/queue-context';
import { usePermissionRespond, UnconfirmedNote } from './tool-card/use-permission-respond';
import type { NativePermissionMode } from '../../shared/permission-types';
import { getWatchState } from '../state/watch-state';
import { usePlanMenu, nextTerminalUpdate } from '../hooks/usePlanMenu';
import { getVisibleScreenText } from '../hooks/terminal-registry';
import { type PlanMenu } from '../parser/plan-menu-parser';
import { answerPlanMenu, sanitizeFeedback, PLAN_TIMING, type PlanAnswer, type PlanAnswerFailure } from '../state/plan-menu-driver';
import { keepTypedTextOnEsc } from '../utils/is-typing-target';
import { openTerminalView } from '../utils/open-terminal-view';

// ExitPlanMode approval cards. Claude Code's plan menu is not fixed, so each button is a row it is actually showing;
// answering types that row's number after re-checking the screen. An unreadable menu shows NO buttons: never guess.
// YouCoded's own engine asks us instead (NativePlanCard, at the end).

const READ_GRACE_MS = 1500;

const FAILURE_COPY: Record<PlanAnswerFailure, string> = {
  'menu-changed': "Claude Code's options changed before that went through, so nothing was sent. Check the options and try again.",
  'menu-gone': 'This plan is no longer waiting in Claude Code, so nothing was sent.',
  'draft-in-terminal': "There's already text in Claude Code's feedback box in terminal view. Finish or clear it there first.",
  'not-taken': "Claude Code didn't react to that in time. Check terminal view to see where it stands.",
  'text-mismatch': "YouCoded couldn't confirm your feedback reached Claude Code, so it wasn't sent. Check terminal view — your text may be waiting in the feedback box there.",
};

/** The plan scrolls inside its box. `why` and `under` are the only copy; nothing sits between the box and the buttons. */
/** What a Yes to the plan lets through without asking, in the plan's own words. */
function allowedWords(allows: unknown): string {
  const said = (Array.isArray(allows) ? allows : []).map((a: unknown) => {
    if (typeof a === 'string') return a;
    const { prompt, tool } = (a ?? {}) as { prompt?: unknown; tool?: unknown };
    return typeof prompt === 'string' && prompt ? prompt : typeof tool === 'string' ? `use ${tool}` : JSON.stringify(a);
  });
  return said.length ? `Yes also allows, without asking again: ${said.join(', ')}.` : '';
}

function PlanFrame({ plan, allows, why, under, children }: { plan: string; allows?: unknown; why?: ReactNode; under?: ReactNode; children?: ReactNode }) {
  const place = useAskQueuePlace();
  const allowed = allowedWords(allows);
  return (
    <div data-testid="plan-approval-card">
      <AskFrame icon="list" title="Go ahead with this plan?" why={allowed ? <>{why}{why ? ' ' : ''}{allowed}</> : why} aside={place.count}>
        {plan && (
          <div className="ask-panel overflow-hidden">
            <div className="ask-plan scroll-mask-y overflow-y-auto px-3 py-2 text-sm text-fg" tabIndex={0}><MarkdownContent content={plan} /></div>
          </div>
        )}
        {children && <div className="ask-foot">{children}</div>}
        {under && <div className="px-1.5 pt-2 text-xs leading-snug text-fg-2">{under}</div>}
      </AskFrame>
    </div>
  );
}

function PlanFeedback({ value, onChange, onSend, disabled, label }: { value: string; onChange: (v: string) => void; onSend: () => void; disabled: boolean; label: string }) {
  return (
    <TextInput
      size="sm" className="ask-note" value={value} maxLength={PLAN_TIMING.maxFeedback} disabled={disabled} placeholder={label} aria-label={label}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => { keepTypedTextOnEsc(e); if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) { e.preventDefault(); if (value.trim()) onSend(); } }}
    />
  );
}

export function PlanApprovalCard({ sessionId, plan, allows, onAnswered, requestId }: {
  sessionId: string;
  plan: string;
  allows?: unknown;
  /** The plan ask's own id. Only a chat another device runs needs it (the pick names the ask, and the menu is read from that device's screen). */
  requestId?: string;
  onAnswered: () => void;
}) {
  const read = usePlanMenu(sessionId, requestId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [open, setOpen] = useState(false);

  const [menu, setMenu] = useState<PlanMenu | null>(read.status === 'ready' ? read.menu : null);
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    if (read.status === 'ready') {
      setMenu(read.menu);
      setGaveUp(false);
      return;
    }
    const t = setTimeout(() => { setGaveUp(true); setMenu(null); }, READ_GRACE_MS);
    return () => clearTimeout(t);
  }, [read]);

  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // The LATEST onAnswered: the card can change under us while keys are typed (hook killed, request id swapped).
  const onAnsweredRef = useRef(onAnswered);
  onAnsweredRef.current = onAnswered;

  const answer = useCallback(async (shown: PlanMenu, a: PlanAnswer) => {
    setSending(true);
    setError(null);
    // Destin, watching deck W-13: full parity. A chat another device runs: that device types the keys against ITS screen; this window sends the pick and the options it showed.
    if (getWatchState(sessionId)) {
      const sent = requestId ? await window.claude.session.promptAnswer(sessionId, { kind: 'plan', requestId, signature: shown.signature, answer: a }).catch(() => null) : null; // benign: no answer is shown below as "could not be reached, so nothing was sent"
      if (!mounted.current) return;
      if (sent && sent.status === 'done') { onAnsweredRef.current(); return; }
      setSending(false);
      setError(sent && sent.status === 'refused' ? sent.message : "The device running this chat could not be reached, so nothing was sent.");
      return;
    }
    const res = await answerPlanMenu(shown.signature, a, {
      read: () => getVisibleScreenText(sessionId),
      // Deliberately bypasses pty-input-gate: driving this menu is its purpose.
      write: (d) => window.claude.session.sendInput(sessionId, d),
      settle: (ms) => nextTerminalUpdate(sessionId, ms),
      now: () => Date.now(),
    });
    if (!mounted.current) return;
    if (res.ok) {
      onAnsweredRef.current();
      return;
    }
    setSending(false);
    setError(FAILURE_COPY[res.reason]);
  }, [sessionId, requestId]);

  if (!menu) {
    return (
      <PlanFrame plan={plan} allows={allows} why={gaveUp
        ? "YouCoded can't read Claude Code's plan options right now, so there are no buttons here. Switch to terminal view to answer the plan there."
        : "Reading Claude Code's options…"}>
        {gaveUp && <Button variant="secondary" size="sm" onClick={() => openTerminalView(sessionId)}>Open terminal view</Button>}
      </PlanFrame>
    );
  }

  const choices = menu.options.filter((o) => o.kind === 'choice');
  const draftInTerminal = !!menu.feedbackDraft;
  const text = sanitizeFeedback(feedback);
  const sendFeedback = () => { if (!sending && !draftInTerminal && text) void answer(menu, { kind: 'feedback', text }); };
  // With words, No sends them as what to change; without, it is Esc, Claude Code's own cancel.
  const no = () => { if (text) sendFeedback(); else void answer(menu, { kind: 'reject' }); };

  return (
    <PlanFrame plan={plan} allows={allows} under={error ? <p role="alert">{error}</p> : sending ? 'Sending to Claude Code…'
      : draftInTerminal ? "There's already text in Claude Code's feedback box in terminal view. Finish or clear it there to send feedback from here." : undefined}>
      <PlanFeedback value={feedback} onChange={setFeedback} onSend={sendFeedback} disabled={sending || (draftInTerminal && !text)}
        label={draftInTerminal ? 'Feedback is being typed in terminal view' : 'What to change?'} />
      <div className="ask-foot-pair ask-foot-snug">
        <AskButton tone="no" disabled={sending || (draftInTerminal && !!text)} onClick={no}>No</AskButton>
        {/* Every row Claude Code is showing, in its own words. Off while there are words to send: a Yes would lose them. */}
        <div className="ask-lead">
          <Menu open={open} onOpenChange={setOpen} align="right" label="Ways to go ahead" className="ask-menu"
            trigger={<AskButton tone="yes" menu aria-haspopup="menu" aria-expanded={open} disabled={sending || !!text || choices.length === 0} onClick={() => setOpen((o) => !o)}>Yes</AskButton>}>
            {choices.map((o) => (
              <MenuItem key={`${o.number}:${o.label}`} disabled={sending} onSelect={() => void answer(menu, { kind: 'choice', number: o.number, label: o.label })}>{o.label}</MenuItem>
            ))}
          </Menu>
        </div>
      </div>
    </PlanFrame>
  );
}

const MODE_NAMES: Partial<Record<NativePermissionMode, string>> = { ask: 'Ask first', 'auto-edit': 'Auto edit', 'full-auto': 'Full auto' };

/** The same card for a YouCoded-engine chat in plan mode: the answer goes to our own permission broker. */
export function NativePlanCard({ requestId, plan, allows, returnMode, onResponded, onFailed }: {
  requestId: string;
  plan: string;
  allows?: unknown;
  /** The mode a Yes goes back to. */
  returnMode?: NativePermissionMode;
  onResponded?: () => void;
  onFailed?: () => void;
}) {
  const [feedback, setFeedback] = useState('');
  const { responding, failure, respond } = usePermissionRespond(onResponded, onFailed);
  const answer = (decision: object) => void respond(() => window.claude.session.respondToPermission(requestId, { decision }));
  const text = feedback.trim();
  const back = returnMode && MODE_NAMES[returnMode];
  // Without words a No keeps the chat in plan mode, to go on discussing.
  const no = () => answer(text ? { behavior: 'deny', updatedInput: { feedback: text } } : { behavior: 'deny' });

  return (
    <PlanFrame plan={plan} allows={allows} why={back ? `Yes switches to ${back} and carries it out.` : 'Yes carries it out.'} under={failure ? <UnconfirmedNote /> : undefined}>
      <PlanFeedback value={feedback} onChange={setFeedback} onSend={no} disabled={responding} label="What to change?" />
      <div className="ask-foot-pair ask-foot-snug">
        <AskButton tone="no" disabled={responding} onClick={no}>No</AskButton>
        <AskButton tone="yes" disabled={responding || !!text} onClick={() => answer({ behavior: 'allow' })}>Yes</AskButton>
      </div>
    </PlanFrame>
  );
}
