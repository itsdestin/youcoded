import { useEffect, useState } from 'react';
import { Button, Callout, CARD_LEVEL_1, Dialog, ErrorState, LoadingState } from '../ui';
import { useClaudeInstall } from '../../hooks/useClaudeInstall';
import { networkOnlineNow } from '../../hooks/useNetworkOnline';
import type { ReactNode } from 'react';
import { useEscClose } from '../../hooks/use-esc-close';
import { plainMessage } from '../../utils/ipc-error';
import type { DevSetupStep } from '../../../shared/dev-types';
import { ContributionWalkthrough } from './ContributionWalkthrough';

type Phase = 'idle' | 'setting-up' | 'ready' | 'failed' | 'open-failed';

const FAILED_AT: Record<DevSetupStep, string> = {
  tools: 'The tools it needs couldn’t be set up, so nothing was downloaded.',
  download: 'The download didn’t finish. Nothing was left behind, so trying again starts cleanly.',
  setup: 'The code downloaded, but setting it up didn’t finish. Nothing was left behind, so trying again downloads it again.',
};

/**
 * A ticket handed over from "Let your assistant try to fix it". `initialInput` starts the new
 * conversation; `onStarted` lets the ticket show that the assistant began.
 */
export type ContributionHandover = { title: string; kind: 'bug' | 'feature'; initialInput: string; onStarted: () => void };

export function ContributePopup({ open, onClose, handover, onChatStarted, screen = 'settings/development/contribute' }: {
  open: boolean; onClose: () => void; handover?: ContributionHandover;
  /** A new conversation opened from here. */
  onChatStarted?: () => void;
  /** Opened from a ticket, this is the ticket flow's next step, so the photo-only build marks it
   *  as the ticket screen's state (screens/settings.ts). */
  screen?: string;
}) {
  useEscClose(open, onClose);
  // Only for wording a failed download: "no network" only when the computer says so.
  const online = networkOnlineNow();
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [failedAt, setFailedAt] = useState<DevSetupStep>('download');
  const [path, setPath] = useState('');

  // The conversation this ends in runs on Claude Code: said before the download, not after it.
  const [claudeMissing, setClaudeMissing] = useState(false);
  const readClaude = () => void Promise.resolve(window.claude?.claudeCode?.status?.({ refresh: true }))
    .then((s) => setClaudeMissing(s?.state === 'not-installed'))
    .catch((e: unknown) => console.warn('[ContributePopup] Claude Code status read failed:', e));
  useEffect(() => { if (open) readClaude(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const claude = useClaudeInstall(readClaude);

  // Setup runs in the main process and survives closing this dialog ("you can close this"), so the
  // status is read on open.
  useEffect(() => {
    if (!open) return;
    let live = true;
    // Optional-chained: runs on mount, so a caller without the bridge must not crash the dialog.
    // Polls while running: a reopened dialog has no setupWorkspace promise to wait on.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      const status = window.claude?.dev?.setupStatus?.();
      if (!status) return;
      void status.then(s => {
        if (!live || s.state === 'idle') return;
        setPath(s.path ?? '');
        setError(s.error ?? '');
        setFailedAt(s.step ?? 'download');
        setPhase(s.state === 'running' ? 'setting-up' : s.state);
        if (s.state === 'running') timer = setTimeout(read, 1000);
      }).catch(() => {/* a status read that fails leaves the normal start screen */});
    };
    read();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [open]);

  const setup = async () => {
    setPhase('setting-up');
    setError('');
    try {
      const r = await window.claude.dev.setupWorkspace();
      // From a ticket the button said "Download and start", so a finished download starts the conversation.
      if (r.ok && handover) { setPath(r.path); await openProject(r.path); return; }
      if (r.ok) { setPath(r.path); setPhase('ready'); }
      // The reason comes from the failed operation, never a guess (docs/error-message-standards.md).
      else { setError(r.error); setFailedAt(r.step ?? 'download'); setPhase('failed'); }
    } catch (e: unknown) {
      // Without the catch a rejection leaves the progress state up for ever.
      // plainMessage: the bridge's raw `remote-unsupported: <channel>` means nothing to anyone.
      setError(plainMessage(e, 'Setup could not finish.'));
      setPhase('failed');
    }
  };

  // The status outlives the dialog, so acknowledging a finished outcome is what ends it; else every
  // later open shows the same old failure.
  const dismiss = () => {
    void window.claude.dev.clearSetupStatus?.().catch(() => {});
    onClose();
  };

  const openProject = async (at: string = path) => {
    try {
      await window.claude.dev.openSessionIn(handover ? { cwd: at, initialInput: handover.initialInput } : { cwd: at });
      if (handover) {
        void window.claude.dev.clearSetupStatus?.().catch(() => {});
        // Kept mounted: the next ticket starts from the status read, not from this one's spinner.
        setPhase('idle');
        handover.onStarted();
        return;
      }
      onChatStarted?.();
      dismiss();
    } catch (e: unknown) {
      // Its own phase: 'failed' would retry setup and clone a second ~1GB workspace.
      setError(plainMessage(e, 'It could not be opened.'));
      setPhase('open-failed');
    }
  };

  // ── Words ──────────────────────────────────────────────────────────────────
  // Every state says what happens on THEIR computer, how big it is, and what comes next.
  // The size is dev-tools.ts's own estimate.
  const forTicket = !!handover;
  const lead = forTicket
    ? <>Your assistant will work on “{handover.title}” in its own copy of YouCoded’s code. Your ticket isn’t sent unless you send it.</>
    : <>You don’t need to know how to code. Describe a change, and your assistant makes it in its own copy of YouCoded’s code.</>;
  const facts: ReactNode[] = [
    'The first time, this downloads YouCoded’s code — about 1 GB, so a few minutes. After that, the same copy is reused.',
    'Your installed app and your own files don’t change.',
    // Said before the download: otherwise the fix reads as though it lands in the app you are using.
    'A change reaches your app only if you send it in and it ships in a YouCoded update.',
    forTicket ? 'Then a new conversation opens with your ticket already in it.' : 'Then you can open it as a new conversation and describe your idea.',
  ];
  const back = forTicket
    ? <Button variant="secondary" className="w-full py-2.5" onClick={onClose}>Back to ticket</Button>
    : null;

  const needsClaude = <>
    <Callout tone="info" actionsPlacement="below" actions={claude.error ? undefined : <Button size="sm" onClick={() => void claude.install()} disabled={claude.installing}>
      {claude.installing ? 'Installing…' : 'Install'}
    </Button>}>Claude Code is needed to work on YouCoded’s code.</Callout>
    {claude.error && <ErrorState variant="inline" message={claude.error.message} details={claude.error.details} onRetry={() => void claude.install()} />}
  </>;

  return <Dialog screen={screen} open={open} onClose={onClose} size="panel" title={forTicket ? (handover.kind === 'bug' ? 'Let your assistant try to fix it' : 'Let your assistant try to build it') : 'Contribute to YouCoded'}>
    <div className="space-y-4">{/* No p-4: the Dialog body already pads. */}

      {/* One card: a small popup with a single card needs no label. */}
      {phase === 'idle' && <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <p className="text-xs text-fg-2 leading-relaxed">{lead}</p>
        <ul className="list-disc ml-4 space-y-1 text-xs text-fg-2 leading-relaxed">{facts.map((f, i) => <li key={i}>{f}</li>)}</ul>
        {!forTicket && <ContributionWalkthrough />}
        {/* Full width. It must never reach the legacy installer (pinned by DevelopmentDesign.test.tsx). */}
        <div className="flex flex-col gap-2">
          {claudeMissing ? needsClaude
            : <Button className="w-full py-2.5" onClick={setup}>{forTicket ? 'Download and start' : 'Download YouCoded’s code'}</Button>}
          {back}
        </div>
      </div>}

      {phase === 'setting-up' && <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <LoadingState verb="Downloading" what="YouCoded’s code" variant="inline" />
        {/* Honest: the download runs in the main process and its status is re-read on open. */}
        <p className="text-xs text-fg-2">About 1 GB, so this can take a few minutes. You can {forTicket ? 'go back to your ticket' : 'close this'} — the download keeps going{forTicket ? '' : ', and you’ll find it here when you come back'}.</p>
        {back}
      </div>}

      {phase === 'ready' && <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <p className="text-sm text-fg">YouCoded’s code is ready on this computer.</p>
        <p className="text-xs text-fg-2">{forTicket
          ? 'A new conversation opens with your ticket in it, and your assistant starts working on it.'
          : <>It’s in your projects, at <code className="text-2xs break-all">{path}</code>. Nothing else on your computer changed.</>}</p>
        <div className="flex flex-col gap-2">
          {/* openSessionIn: a finished setup must OPEN the project, not just close the dialog. */}
          {claudeMissing ? needsClaude
            : <Button className="w-full py-2.5" onClick={() => void openProject()}>{forTicket ? 'Start' : 'Open it'}</Button>}
          {back ?? <Button variant="secondary" className="w-full py-2.5" onClick={dismiss}>Not now</Button>}
        </div>
      </div>}

      {/* A failure replaces the buttons it came from, inside the card it is about. */}
      {/* Plain words first, the raw reason folded under Details: operation output is for a bug report. */}
      {phase === 'open-failed' && <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <p className="text-sm text-fg">YouCoded’s code is ready on this computer.</p>
        {/* Details sits inside the error box. */}
        <Callout tone="danger" actionsPlacement="below" details={error ?? undefined} actions={<>
          {back && <Button size="sm" variant="secondary" onClick={onClose}>Back to ticket</Button>}
          <Button size="sm" onClick={() => void openProject()}>Try again</Button>
        </>}>The new conversation didn’t open. The code is still on this computer, so trying again picks up where this left off.</Callout>
      </div>}

      {phase === 'failed' && <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <p className="text-xs text-fg-2 leading-relaxed">{lead}</p>
        <Callout tone={online ? 'danger' : 'warning'} actionsPlacement="below" details={error ?? undefined} actions={<>
          {back && <Button size="sm" variant="secondary" onClick={onClose}>Back to ticket</Button>}
          <Button size="sm" onClick={setup}>Try again</Button>
        </>}>{online
          ? FAILED_AT[failedAt]
          : 'This computer isn’t connected to a network, so the download couldn’t start.'}</Callout>
      </div>}

    </div>
  </Dialog>;
}
