import { fingerSized } from '../device';
import { getWatchState } from '../state/watch-state';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, TextInput } from './ui';
import { usePlanMenu, nextTerminalUpdate } from '../hooks/usePlanMenu';
import { getVisibleScreenText } from '../hooks/terminal-registry';
import { feedbackOption, type PlanMenu } from '../parser/plan-menu-parser';
import { answerPlanMenu, sanitizeFeedback, PLAN_TIMING, type PlanAnswer, type PlanAnswerFailure } from '../state/plan-menu-driver';

// ExitPlanMode approval card. Claude Code's plan menu is not fixed, so each button is a row it is actually showing;
// answering types that row's number after re-checking the screen. An unreadable menu shows NO buttons: never guess.

const READ_GRACE_MS = 1500;

const FAILURE_COPY: Record<PlanAnswerFailure, string> = {
  'menu-changed': "Claude Code's options changed before that went through, so nothing was sent. Check the options and try again.",
  'menu-gone': 'This plan is no longer waiting in Claude Code, so nothing was sent.',
  'draft-in-terminal': "There's already text in Claude Code's feedback box in terminal view. Finish or clear it there first.",
  'not-taken': "Claude Code didn't react to that in time. Check terminal view to see where it stands.",
  'text-mismatch': "YouCoded couldn't confirm your feedback reached Claude Code, so it wasn't sent. Check terminal view — your text may be waiting in the feedback box there.",
};

// Colour follows Claude Code's wording: approve green, "No" red, else blue.
const CHOICE_STYLES = {
  accept: 'bg-green-600/60 hover:bg-green-600/80 text-green-100',
  reject: 'bg-red-600/60 hover:bg-red-600/80 text-red-100',
  neutral: 'bg-blue-600/60 hover:bg-blue-600/80 text-blue-100',
};
function styleFor(label: string): string {
  if (/^yes\b/i.test(label)) return CHOICE_STYLES.accept;
  if (/^no\b/i.test(label)) return CHOICE_STYLES.reject;
  return CHOICE_STYLES.neutral;
}

export function PlanApprovalCard({ sessionId, onAnswered, requestId }: {
  sessionId: string;
  /** The plan ask's own id. Only a chat another device runs needs it (the pick names the ask, and the menu is read from that device's screen). */
  requestId?: string;
  /** Called once Claude Code has taken the answer (its menu left the screen). */
  onAnswered: () => void;
}) {
  const read = usePlanMenu(sessionId, requestId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');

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

  const pad = fingerSized() ? 'py-2' : 'py-1';
  const wrap = 'px-3 py-2 border-t border-edge bg-inset/30 space-y-2';

  if (!menu) {
    return (
      <div className={wrap} data-testid="plan-approval-card">
        <p className="text-xs text-fg-dim leading-relaxed">
          {gaveUp
            ? "YouCoded can't read Claude Code's plan options right now, so there are no buttons here. Switch to terminal view to answer the plan there."
            : "Reading Claude Code's options…"}
        </p>
      </div>
    );
  }

  const fb = feedbackOption(menu);
  const choices = menu.options.filter((o) => o.kind === 'choice');
  const draftInTerminal = !!menu.feedbackDraft;
  const text = sanitizeFeedback(feedback);
  const canSend = !sending && !draftInTerminal && text.length > 0;
  const sendFeedback = () => { if (canSend) void answer(menu, { kind: 'feedback', text }); };

  return (
    <div className={wrap} data-testid="plan-approval-card">
      {choices.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {choices.map((o) => (
            <button
              key={`${o.number}:${o.label}`}
              disabled={sending}
              onClick={() => void answer(menu, { kind: 'choice', number: o.number, label: o.label })}
              className={`px-3 ${pad} text-xs font-medium rounded-lg text-left transition-colors disabled:opacity-50 ${styleFor(o.label)}`}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
      {/* Claude Code's free-text row. */}
      <div className="flex items-center gap-2">
        <TextInput
          size="sm"
          className="flex-1 min-w-0"
          value={feedback}
          maxLength={PLAN_TIMING.maxFeedback}
          disabled={sending || draftInTerminal}
          placeholder={draftInTerminal ? 'Feedback is being typed in terminal view' : fb.label}
          aria-label={draftInTerminal ? 'Feedback is being typed in terminal view' : fb.label}
          onChange={(e) => setFeedback(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) { e.preventDefault(); sendFeedback(); } }}
        />
        <Button size="sm" disabled={!canSend} onClick={sendFeedback}>
          Send
        </Button>
      </div>
      <div className="flex items-center gap-2">
        {/* Esc, Claude Code's own cancel; it has no menu row. */}
        <Button variant="ghost" size="sm" disabled={sending} onClick={() => void answer(menu, { kind: 'reject' })}>
          Don&apos;t proceed
        </Button>
        {sending && <span className="text-3xs text-fg-muted">Sending to Claude Code…</span>}
      </div>
      {draftInTerminal && (
        <p className="text-3xs text-fg-muted leading-relaxed">
          There&apos;s already text in Claude Code&apos;s feedback box in terminal view. Finish or clear it there to send feedback from here.
        </p>
      )}
      {error && (
        <p role="alert" className="text-3xs text-fg-muted leading-relaxed">{error}</p>
      )}
    </div>
  );
}
