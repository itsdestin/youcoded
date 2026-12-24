import React, { useEffect, useState } from 'react';
import { memoWhileClosed } from '../memo-while-closed';
import { APP_VERSION, versionLine } from '../../app-version';
import { featureWorks } from '../../feature-gate';
import { buildIssueBody, buildPrefillUrl } from '../../../shared/issue-link';
import { plainMessage } from '../../utils/ipc-error';
import { Button, Callout, CARD_LEVEL_1, Dialog, FoldRow, LoadingState, Pill, SectionLabel, SegmentedTabs, SettingRow, Textarea, TextInput, Toggle } from '../ui';
import type { PillTone } from '../ui/Pill';
import { useEscClose } from '../../hooks/use-esc-close';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { networkOnlineNow } from '../../hooks/useNetworkOnline';
import { deviceNoun, getCapabilities, isRemoteMode } from '../../platform';
import { ContributePopup } from './ContributePopup';
import { readableLog } from '../../utils/readable-log';

// A failure is not a phase: it renders on the review step with the draft intact, so retrying costs nothing.
type Phase = 'draft' | 'review' | 'sending' | 'sent' | 'opened' | 'handed-over';

// "Let your assistant try to fix it": set up the code, open a session, hand it the description.
const HANDOVER_PROMPT = (kind: string, description: string, errorDetails: string) =>
  kind === 'bug'
    ? `I just filed (or am about to file) a bug against YouCoded. Here's what I described: «${description}». `
      // The error details travel here, only when the user left them ticked (the description is never pre-filled).
      + (errorDetails ? `The error details: «${errorDetails}». ` : '')
      + `Investigate the codebase in this workspace and propose a fix. Read \`docs/PITFALLS.md\` first, `
      + `and check both desktop and Android touchpoints if the bug could affect either.`
    : `I want to add a new feature to YouCoded. Here's what I'm asking for: «${description}». `
      + `Read \`docs/PITFALLS.md\`, then use the brainstorming skill to design it before writing code. `
      + `Both desktop and Android share the React UI — keep that in mind.`;

/**
 * What opened this report, when something failed.
 * `diagnose` ("Diagnose with the assistant"): opens on the review step with the AI disclosure expanded,
 * since that action promises to hand the error over.
 */
export type ReportContext = { error?: string; surface?: string; diagnose?: boolean };

function BugReportPopupImpl({ open, onClose, context, onChatStarted }: {
  open: boolean; onClose: () => void; context?: ReportContext;
  /** "Let your assistant try to fix it" opened a new conversation. */
  onChatStarted?: () => void;
}) {
  // "Let your assistant try to fix it" hands off to Contribute, which opens on top of this popup and
  // owns Escape while it shows.
  const [contributing, setContributing] = useState(false);
  useEscClose(open && !contributing, onClose);
  // Closing or going back must not discard the draft.
  const [kind, setKind] = useState<'bug' | 'feature'>('bug');
  // A paired screen of an older computer is refused sending, logs and rewording: there the ticket is finished in GitHub.
  // A current computer says it accepts changes from a paired screen, and then sends the ticket itself.
  const here = featureWorks('report-a-bug') && (!isRemoteMode() || getCapabilities().projectWrites);
  // "Diagnose" opens on review for its AI help; where that is refused, review would be empty, so: the draft.
  const toReview = !!context?.diagnose && here;
  const [phase, setPhase] = useState<Phase>(toReview ? 'review' : 'draft');
  const [title, setTitle] = useState('');
  // Never pre-filled: where it happened and the error travel as the "The error you saw" choice instead.
  const [description, setDescription] = useState('');
  const [includeContext, setIncludeContext] = useState(true);
  const [logs, setLogs] = useState(false);
  const [logsBusy, setLogsBusy] = useState(false);
  const [logText, setLogText] = useState('');
  // Its own state: in `error` it would read as "Your ticket wasn't sent" before anything was sent.
  const [logsError, setLogsError] = useState('');
  const [attachments, setAttachments] = useState(false);
  const [aiInfo, setAiInfo] = useState(!!context?.diagnose);
  const [error, setError] = useState('');

  const [url, setUrl] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState('');
  const [openPiece, setOpenPiece] = useState<string | null>(null);
  const review = phase === 'review';
  const narrow = useNarrowViewport();
  // Only for wording a failed send: "no network" is said only when the computer reports none.
  const online = networkOnlineNow();

  // An effect, not only useState's first value: callers keep this popup mounted and open it by handing
  // it a context, after the initial values have run.
  useEffect(() => {
    if (context?.diagnose && here) { setPhase('review'); setAiInfo(true); }
  }, [context]);

  // Callers keep this mounted, so closing has to put it back itself: a finished ticket starts over, an unsent
  // one keeps its words. Logs are never kept: an old copy would be sent as "recent".
  useEffect(() => {
    if (open) return;
    setLogs(false); setLogText(''); setLogsError(''); setOpenPiece(null);
    if (phase === 'handed-over') { setPhase('draft'); return; }
    if (phase !== 'sent' && phase !== 'opened') return;
    setPhase('draft'); setKind('bug'); setTitle(''); setDescription(''); setIncludeContext(true);
    setAttachments(false); setAiInfo(false); setAiNote(''); setError(''); setUrl(''); setTruncated(false);
    // Only on closing: a send that finishes while closed still shows its result once.
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // The error details are offered only when the ticket was opened from an error; bug tickets only.
  const isBug = kind === 'bug';
  const errorDetails = [context?.surface && `This happened in ${context.surface}.`, context?.error].filter(Boolean).join('\n');
  const hasErrorDetails = isBug && !!errorDetails;
  const errorOn = hasErrorDetails && includeContext;

  // Ticking the box reads the logs then, so the text is on screen for review, never collected silently.
  const chooseLogs = async (on: boolean) => {
    setLogs(on);
    setLogsError('');
    if (!on || logText) return;
    setLogsBusy(true);
    try {
      setLogText(readableLog(await window.claude.dev.logTail(200)));
    } catch (e: unknown) {
      setLogText('');
      setLogsError(plainMessage(e, 'The recent logs could not be read, so none are attached.'));
    } finally {
      setLogsBusy(false);
    }
  };

  const improve = async () => {
    setAiBusy(true);
    setAiNote('');
    try {
      const r = await window.claude.dev.summarizeIssue({
        kind, description,
        log: kind === 'bug' && logs ? logText : undefined,
      });
      if (r.assisted) {
        // Its words replace yours only when it actually produced some.
        if (r.title) setTitle(r.title);
        if (r.summary) setDescription(r.summary);
        setAiNote('Rewritten. Read it before you send it — the wording is the assistant’s, the ticket is yours.');
      } else {
        setAiNote(r.unavailable || 'Nothing rewrote it, so your wording is unchanged.');
      }
    } catch (e: unknown) {
      setAiNote(plainMessage(e, 'The assistant could not be reached, so your wording is unchanged.'));
    } finally {
      setAiBusy(false);
    }
  };

  // Contribute is the one place that explains and runs the ~1 GB download; the ticket's words go with it.
  const handOver = () => { setError(''); setContributing(true); };

  const send = async () => {
    setError('');
    setTruncated(false);
    setPhase('sending');
    try {
      // Assembled here, not typed into the box: the draft stays the user's words, and only what they
      // reviewed under Error details is attached. The main process adds the version line itself.
      const evidence = errorOn ? `${description}\n\n---\n**Error details:**\n${errorDetails}` : description;
      if (!here) {
        const body = buildIssueBody({ kind, summary: '', description: evidence, version: APP_VERSION || 'unknown', platform: 'browser', os: navigator.userAgent });
        const link = buildPrefillUrl({ title, body, label: kind === 'bug' ? 'bug' : 'enhancement' });
        setTruncated(link.includes('truncated%5D'));
        setUrl(link);
        // Nothing may be awaited before this, or the browser blocks the new tab.
        await window.claude.shell.openExternal(link);
        setPhase('opened');
        return;
      }
      const r = await window.claude.dev.submitIssue({
        kind, title, description: evidence,
        log: kind === 'bug' && logs ? logText : undefined,
        label: kind === 'bug' ? 'bug' : 'enhancement',
        // GitHub uploads a file the moment it is attached, so an attachment ticket
        // is finished in the browser and must not be created here first.
        browserOnly: attachments,
      });
      if (r.ok) { setUrl(r.url); setPhase('sent'); return; }
      if ('needsBrowser' in r) {
        // Not a failure: nobody is signed in, or this is the attachment route.
        setTruncated(r.truncated);
        setUrl(r.fallbackUrl);
        // Awaited, so "open in your browser" is only said when a browser really opened. A phone's browser
        // blocks a tab that no press opened, so there the button opens it.
        if (!isRemoteMode()) await window.claude.shell.openExternal(r.fallbackUrl);
        setPhase('opened');
        return;
      }
      // Back to the review step with every field still in state.
      setError(r.error);
      setPhase('review');
    } catch (e: unknown) {
      // plainMessage: the bridge's raw `remote-unsupported: <channel>` means nothing to anyone.
      setError(plainMessage(e, 'Your ticket could not be sent.'));
      setPhase('review');
    }
  };


  const missing = !title.trim() || !description.trim();
  // Signed out, the computer cannot file it: the send finishes on GitHub's own page, so the button says so.
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    if (!open || !here) return;
    let live = true;
    void Promise.resolve(window.claude.github?.status?.())
      // Only a plain "no" counts: an unanswered or odd reply leaves the direct send.
      .then((s) => { if (live) setSignedOut(s?.authed === false); })
      .catch((e: unknown) => console.warn('[BugReportPopup] GitHub status read failed:', e));
    return () => { live = false; };
  }, [open, here]);
  const inBrowser = attachments || !here || signedOut;
  const sendLabel = inBrowser ? 'Continue in GitHub' : 'Submit public ticket';
  const backToDraft = () => { setError(''); setPhase('draft'); };
  const toggle = (id: string) => (on: boolean) => setOpenPiece(on ? id : null);

  // Side by side, filled on the right; at phone width stacked, filled on top.
  const pair = (secondary: React.ReactNode, primary: React.ReactNode) => narrow
    ? <div className="flex flex-col gap-2">{primary}{secondary}</div>
    : <div data-parts-agree="ticket buttons" className="flex items-center justify-end gap-2">{secondary}{primary}</div>;
  const wide = narrow ? 'w-full py-2.5' : '';

  // ── One "include" choice ───────────────────────────────────────────────────
  // A plain hint under every title (no (i)), and a switch: the guide's setting row.
  const tick = (o: { title: string; hint: string; label: string; checked: boolean; onChange: (v: boolean) => void }) =>
    <SettingRow key={o.label} variant="item" title={o.title} description={o.hint}
      control={<Toggle aria-label={o.label} checked={o.checked} onChange={o.onChange} />} />;

  // GitHub uploads a file the moment it is attached.
  const filesNotice = <Callout>GitHub uploads a file as soon as you attach it — before you submit the issue — so check and crop it first. You attach files yourself in your browser; nothing is uploaded from here.</Callout>;

  // ── Draft ────────────────────────────────────────────────────────────────
  const ticketCard = <section>
    <SectionLabel className="mb-2">Your ticket</SectionLabel>
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <SegmentedTabs aria-label="Report type" variant="contained" value={kind} onChange={(id) => setKind(id === 'feature' ? 'feature' : 'bug')} tabs={[{ id: 'bug', label: 'Bug' }, { id: 'feature', label: 'Feature' }]} />
      <div className="space-y-2">
        <label htmlFor="report-title" className="block text-xs text-fg-2">Title</label>
        <TextInput id="report-title" className="w-full" value={title} onChange={e => setTitle(e.target.value)} placeholder="A short summary" />
        <label htmlFor="report-description" className="block text-xs text-fg-2">Description</label>
        <Textarea id="report-description" className="w-full h-28" value={description} onChange={e => setDescription(e.target.value)} placeholder={isBug ? 'What happened? What did you expect? What steps caused it?' : 'What would you like to do, and how would it help?'} />
      </div>
      {/* The public line and the reason the button is grey, at the card's foot. */}
      <p className="text-2xs text-fg-2">Tickets are public on GitHub, where anyone can read them.{missing && ' Add a title and a description to carry on.'}</p>
    </div>
  </section>;

  // Away from the computer only the error choice is left; with none, there is no card to show.
  const includeCard = (here || hasErrorDetails) && <section>
    <SectionLabel className="mb-2">Include with ticket</SectionLabel>
    <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
      {hasErrorDetails && tick({
        title: 'The error you saw', label: 'Include error details', checked: includeContext, onChange: setIncludeContext,
        hint: context?.error ? `Adds where it happened (${context.surface ?? 'this screen'}) and the error message.` : `Adds where it happened (${context?.surface}).`,
      })}
      {here && isBug && tick({
        title: 'Recent logs', label: 'Include recent logs', checked: logs, onChange: chooseLogs,
        // The app hides known key and password shapes but cannot catch everything, and the ticket is public.
        hint: 'The app’s last 200 lines of activity, posted publicly. Passwords and keys it recognizes are hidden, but it can miss some, so read them and remove anything private before sending.',
      })}
      {logsError && <Callout tone="warning">{logsError}</Callout>}
      {here && tick({
        title: 'Screenshots or files', label: 'Finish with attachments in GitHub', checked: attachments, onChange: setAttachments,
        hint: 'You finish the ticket in your browser and attach them there.',
      })}
      {attachments && filesNotice}
    </div>
  </section>;

  // ── Review ───────────────────────────────────────────────────────────────
  // The ticket as it will read. The same card carries the outcome afterwards: a pill and one line.
  const summaryCard = (status?: { tone: PillTone; text: string }, foot?: React.ReactNode) => <section>
    <SectionLabel className="mb-2">Your ticket</SectionLabel>
    <div className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>
      <div data-centres-agree="ticket title" className="flex items-center gap-2 min-w-0 flex-wrap">
        <span className="text-sm font-medium text-fg min-w-0 break-words">{title.trim() || 'No title yet'}</span>
        <Pill tone="info">{isBug ? 'Bug' : 'Feature'}</Pill>
        {status && <Pill tone={status.tone}>{status.text}</Pill>}
      </div>
      <p className="text-xs text-fg-2 whitespace-pre-wrap break-words">{description.trim() || 'No description yet.'}</p>
      <div className="text-2xs text-fg-muted pt-1 space-y-1">{foot ?? <>
        {/* The one fact the cards around cannot carry: it is public. Target: main/dev-tools.ts. */}
        <p>Posted publicly on GitHub in itsdestin/youcoded — anyone can read it.</p>
        {inBrowser && <p>You’ll finish it on GitHub’s website, which needs a free GitHub account.</p>}
      </>}</div>
    </div>
  </section>;

  const logLines = logText ? logText.split('\n').filter(Boolean).length : 0;
  // Folded rows; each opens inside its own box.
  const sentWithIt = <section>
    <SectionLabel className="mb-2">Sent with it</SectionLabel>
    <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
      {/* Always listed: every ticket carries the app version and system (dev-tools.ts). */}
      <SettingRow variant="item" title="App version and system" description={`${versionLine()} — always sent, so maintainers know what you’re running`} />
      {errorOn && <FoldRow title="The error you saw" description={context?.surface ? `From ${context.surface}` : 'The error message'} open={openPiece === 'error'} onToggle={toggle('error')}>
        <p className="text-xs text-fg-2 font-mono whitespace-pre-wrap break-all">{errorDetails}</p>
      </FoldRow>}
      {isBug && logs && <FoldRow title="Recent logs" description={logsBusy ? 'Reading recent logs…' : logsError ? logsError : logLines ? `${logLines} lines — open to read or remove anything private` : 'No recent log lines were found.'} open={openPiece === 'logs'} onToggle={toggle('logs')}>
        {/* Filled by logTail. */}
        <Textarea id="report-logs" aria-label="Logs to review" className="w-full field-sizing-content max-h-72" rows={Math.max(logLines, 1)} value={logText} onChange={e => setLogText(e.target.value)} placeholder={logsBusy ? 'Reading recent logs…' : 'No recent log lines were found.'} />
      </FoldRow>}
      {attachments && filesNotice}
    </div>
  </section>;

  // AI help: only on the review step, folded.
  const aiHelp = <FoldRow title="Optional AI help" open={aiInfo} onToggle={setAiInfo}>
    <div className="space-y-2">
      <p className="text-xs text-fg-2">Only this ticket and what you chose to include go to your assistant. Nothing is sent automatically; it uses your plan.</p>
      {/* Never a silent no-op when nothing was rewritten. */}
      {aiNote && <p className="text-xs text-fg-2">{aiNote}</p>}
      <SettingRow variant="item" title="Improve the wording" description="Rewrites your title and description. You read it before sending."
        control={<Button size="sm" variant="secondary" aria-label="Improve wording with the assistant" disabled={aiBusy} onClick={improve}>{aiBusy ? 'Rewriting…' : 'Rewrite'}</Button>} />
      {/* WHY gated: the hand-over downloads the code with git, impossible where programs cannot run (iPhone); a paired screen may not start it. */}
      {getCapabilities().programs && featureWorks('dev-workspace') && <SettingRow variant="item" title={isBug ? 'Let your assistant try to fix it' : 'Let your assistant try to build it'}
        description="Opens a new conversation that works on it, in your assistant’s own copy of YouCoded’s code. Uses a lot of your plan."
        control={<Button size="sm" variant="secondary" aria-label={isBug ? 'Let your assistant try to fix it' : 'Let your assistant try to build it'} disabled={!description.trim()} onClick={handOver}>Start</Button>} />}
    </div>
  </FoldRow>;

  // A failed action REPLACES the buttons it came from .
  const failure = error && <Callout tone={online ? 'danger' : 'warning'} actionsPlacement="below"
    actions={<>
      <Button size="sm" variant="secondary" onClick={backToDraft}>Back to draft</Button>
      <Button size="sm" onClick={send}>Try again</Button>
    </>}>
    {online
      ? <>Your ticket wasn’t sent. {error} Your draft is still here.</>
      : <>This {deviceNoun()} isn’t connected to a network, so your ticket wasn’t sent. Your draft is still here.</>}
  </Callout>;

  const sendButtons = failure || pair(
    <Button variant="secondary" className={wide} onClick={backToDraft}>Back to draft</Button>,
    <Button className={wide} disabled={missing} onClick={send}>{sendLabel}</Button>,
  );

  // A wait sits where the buttons were, in the same card.
  const waiting = (what: React.ReactNode, hint?: string) => <div className={`${CARD_LEVEL_1} p-3 space-y-1`}>
    {what}
    {hint && <p className="text-xs text-fg-2">{hint}</p>}
  </div>;
  const openTicket = () => void window.claude.shell.openExternal(url);

  // Buttons that act on the whole popup sit in its pinned footer, in view while the cards scroll.
  const footer = phase === 'draft'
    // A lone main action is full width .
    ? <Button className="w-full py-2.5" disabled={missing} onClick={() => setPhase('review')}>Review ticket</Button>
    : review ? sendButtons
    // A button, not the raw address.
    : phase === 'sent' ? pair(<Button variant="secondary" className={wide} onClick={onClose}>Done</Button>,
      <Button className={wide} onClick={openTicket}>Open my ticket</Button>)
    // The way back into the browser.
    : phase === 'opened' ? pair(<Button variant="secondary" className={wide} onClick={onClose}>Done</Button>,
      <Button className={wide} onClick={openTicket}>Open in browser</Button>)
    // The ticket is still unsent here, so sending it is the obvious next step.
    : phase === 'handed-over' ? pair(<Button variant="secondary" className={wide} onClick={onClose}>Done</Button>,
      <Button className={wide} disabled={missing} onClick={send}>{sendLabel}</Button>)
    : undefined;

  return <>
  <Dialog screen="settings/development/bug-report" open={open} onClose={onClose} size="document" title="Submit a ticket" footer={footer}>
    <div className="space-y-4">{/* No p-4: the Dialog body already pads. */}

      {phase === 'draft' && <>
        {ticketCard}
        {includeCard}
      </>}

      {review && <>
        {summaryCard()}
        {sentWithIt}
        {here && aiHelp}
      </>}

      {/* Only a box under the label: the ticket card and a second "sending" card read as two things. */}
      {phase === 'sending' && <section>
        <SectionLabel className="mb-2">Your ticket</SectionLabel>
        {waiting(<LoadingState verb="Sending" what="your ticket" variant="inline" />)}
      </section>}

      {phase === 'sent' && <>
        {summaryCard({ tone: 'ok', text: 'Submitted' },
          <p>Submitted to GitHub, where anyone can read it. Maintainers decide what happens next.</p>)}
      </>}

      {phase === 'opened' && <>
        {summaryCard({ tone: 'info', text: 'Finish in GitHub' }, <>
          {/* The attachment route: nothing is submitted here. */}
          <p>{here && isRemoteMode()
            ? `It’s ready in GitHub with everything you wrote. ${attachments ? 'Open it, attach your screenshots or files there, then submit it.' : 'Open it and submit it there.'}`
            : `It’s open in your browser with everything you wrote. ${attachments ? 'Attach your screenshots or files there, then submit it.' : 'Submit it there.'}`}</p>
          {/* The prefilled link has a length limit; say when it cut. */}
          {truncated && <p>It was too long for a browser link, so part of the details was left out. Paste anything missing before you submit.</p>}
        </>)}
      </>}

      {phase === 'handed-over' && <>
        {summaryCard({ tone: 'neutral', text: 'Not sent' },
          <p>Your assistant is working on {isBug ? 'a fix' : 'your feature'} in a new conversation. Nothing was sent to GitHub — you can still send this ticket.</p>)}
      </>}

    </div>
  </Dialog>
  {/* On top of the ticket, not in its place, so Escape closes only the top layer. */}
  <ContributePopup open={open && contributing} onClose={() => setContributing(false)} screen="settings/development/bug-report"
    handover={{ title: title.trim(), kind: isBug ? 'bug' : 'feature', initialInput: HANDOVER_PROMPT(kind, description, errorOn ? errorDetails : ''),
      onStarted: () => { setContributing(false); setPhase('handed-over'); onChatStarted?.(); } }} />
  </>;
}

// Same reason as SettingsPanel: a closed report form is never rebuilt by a parent re-render.
export const BugReportPopup = memoWhileClosed(BugReportPopupImpl);
