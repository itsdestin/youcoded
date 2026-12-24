// Bring ChatGPT or Claude chats in: how to get the export, pick it, see what is in it, import. The work runs on the
// computer (main/chat-import); nothing is uploaded.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog, ErrorState, FieldError, OneJobCard, OneJobText, ProgressBar } from './ui';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import { plainMessage } from '../utils/ipc-error';
import type { ChatImportCounts, ChatImportError, ChatImportProgress } from '../../shared/chat-import-types';

interface Props {
  onClose: () => void;
  /** Called with the folder's path when the person asks to see it. */
  onDone: (folder: string) => void;
}

type Step =
  | { kind: 'start'; error?: ChatImportError }
  | { kind: 'counting'; path: string }
  | { kind: 'counted'; path: string; counts: ChatImportCounts; folder: string }
  | { kind: 'importing'; path: string }
  | { kind: 'done'; counts: ChatImportCounts; imported: number; folder: string }
  | { kind: 'stopped'; imported: number; folder: string }
  | { kind: 'failed'; path: string; detail?: string };

const SENTENCE: Record<Exclude<ChatImportError, 'failed'>, string> = {
  'not-export': 'That isn’t a ChatGPT or Claude export. Choose the .zip they sent you; it has a file called conversations.json inside.',
  damaged: 'That file is damaged or didn’t finish downloading. Download the export again.',
  'too-big': 'That export is too large to import.',
  encrypted: 'That .zip is locked with a password. Choose the one you downloaded, unchanged.',
  disk: 'YouCoded couldn’t save the files. Check the free space on this computer and that your YouCoded folder can be changed, then try again.',
};

const NAME = { chatgpt: 'ChatGPT', claude: 'Claude' } as const;
const chats = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'chat' : 'chats'}`;

function Leftovers({ counts }: { counts: ChatImportCounts }) {
  return (
    <>
      {counts.unreadable > 0 && <p>{chats(counts.unreadable)} couldn’t be read.</p>}
      {counts.empty > 0 && <p>{chats(counts.empty)} had nothing in {counts.empty === 1 ? 'it' : 'them'}.</p>}
    </>
  );
}

export default function ImportChatsModal({ onClose, onDone }: Props) {
  const [step, setStep] = useState<Step>({ kind: 'start' });
  const [progress, setProgress] = useState<ChatImportProgress | null>(null);
  const [report, setReport] = useState<ReportContext | null>(null);
  // Answers that arrive after Cancel or close belong to a run nobody is looking at.
  const runRef = useRef(0);
  const mountedRef = useRef(true);
  const working = step.kind === 'counting' || step.kind === 'importing';

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!working) return;
    setProgress(null);
    const timer = setInterval(() => {
      if (document.hidden) return;
      window.claude.chatImport.progress()
        .then((p) => { if (mountedRef.current && p) setProgress(p); })
        .catch(() => { /* benign: the bar waits for the next tick */ });
    }, 300);
    return () => clearInterval(timer);
  }, [working, step.kind]);

  const run = useCallback(async (path: string, dryRun: boolean) => {
    const mine = ++runRef.current;
    setStep({ kind: dryRun ? 'counting' : 'importing', path });
    try {
      const r = await window.claude.chatImport.run(path, dryRun);
      // A cancelled import still has something to say: how far it got.
      const stopped = r.ok && r.cancelled && !dryRun;
      if (!mountedRef.current || (mine !== runRef.current && !stopped)) return;
      if (r.ok === false) setStep(r.error === 'failed' ? { kind: 'failed', path, detail: r.detail } : { kind: 'start', error: r.error });
      else if (r.cancelled) setStep(dryRun ? { kind: 'start' } : { kind: 'stopped', imported: r.imported, folder: r.folder });
      else if (dryRun) setStep({ kind: 'counted', path, counts: r.counts, folder: r.folder });
      else setStep({ kind: 'done', counts: r.counts, imported: r.imported, folder: r.folder });
    } catch (err) {
      if (mountedRef.current && mine === runRef.current) setStep({ kind: 'failed', path, detail: plainMessage(err) });
    }
  }, []);

  const pick = useCallback(async () => {
    try {
      const path = await window.claude.chatImport.pick();
      if (path && mountedRef.current) await run(path, true);
    } catch (err) {
      if (mountedRef.current) setStep({ kind: 'failed', path: '', detail: plainMessage(err) });
    }
  }, [run]);

  const stop = () => {
    // Counting has written nothing, so it goes straight back; importing waits to say how far it got.
    if (step.kind === 'counting') { runRef.current++; setStep({ kind: 'start' }); }
    void window.claude.chatImport.cancel();
  };

  const openFolder = async (folder: string) => {
    // Listed again in case the person removed it from their projects since an earlier import.
    try { await window.claude.folders.add(folder); }
    catch { /* benign: it is still listed from the import, or Project View stays where it was */ }
    onDone(folder);
  };

  // Once chats are in, leaving shows the new project, as every other way of adding one does.
  const added = step.kind === 'done' || (step.kind === 'stopped' && step.imported > 0);
  const close = () => {
    if (added) { void openFolder(step.folder); return; }
    if (working) void window.claude.chatImport.cancel();
    onClose();
  };

  const fresh = step.kind === 'counted' ? step.counts.found - step.counts.already : 0;

  return (
    <>
      <Dialog
        open
        onClose={close}
        // Escape or a click outside must not abandon a long import by accident; Cancel stops it.
        busy={step.kind === 'importing'}
        // Short enough not to be cut off in a narrow window.
        title="Import chats"
        size="panel"
        screen="projects/import-chats"
      >
        {step.kind === 'start' && (
          <OneJobCard actions={<>
            <Button onClick={() => void pick()}>{step.error && step.error !== 'disk' ? 'Choose another file' : 'Choose the .zip file'}</Button>
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
          </>}>
            <OneJobText>
              <ol className="list-decimal pl-4 space-y-1">
                <li>In ChatGPT: Settings, Data controls, Export data. In Claude: Settings, Privacy, Export data.</li>
                <li>They email you a link. Download the .zip file.</li>
                <li>Choose that file here.</li>
              </ol>
              <p>Each chat becomes a file in a folder called Imported chats. Nothing is uploaded.</p>
              <p>Only chats come over, not saved memory or custom instructions.</p>
            </OneJobText>
            {step.error && step.error !== 'failed' && <FieldError as="div">{SENTENCE[step.error]}</FieldError>}
          </OneJobCard>
        )}

        {working && (
          <OneJobCard actions={<Button variant="secondary" onClick={stop}>Cancel</Button>}>
            <OneJobText>
              <p>
                {step.kind === 'counting' ? 'Reading the file…' : 'Importing…'}
                {progress ? ` ${chats(progress.chats)} so far` : ''}
              </p>
              <ProgressBar percent={progress?.percent ?? 0} aria-label={step.kind === 'counting' ? 'Reading the file' : 'Importing chats'} />
            </OneJobText>
          </OneJobCard>
        )}

        {step.kind === 'counted' && (
          <OneJobCard actions={<>
            {fresh > 0 && <Button onClick={() => void run(step.path, false)}>Import {chats(fresh)}</Button>}
            {fresh === 0 && step.counts.already > 0 && <Button onClick={() => void openFolder(step.folder)}>View chats</Button>}
            {fresh === 0 && step.counts.already === 0 && <Button onClick={() => void pick()}>Choose another file</Button>}
            <Button variant="secondary" onClick={onClose}>{fresh > 0 ? 'Cancel' : 'Close'}</Button>
          </>}>
            <OneJobText>
              <p className="text-fg">Found {chats(step.counts.found)} from {NAME[step.counts.source]}.</p>
              {step.counts.already > 0 && (
                <p>{fresh === 0 ? 'All of them are already imported.' : `${chats(step.counts.already)} already imported, so ${step.counts.already === 1 ? 'it' : 'they'} will be skipped.`}</p>
              )}
              <Leftovers counts={step.counts} />
            </OneJobText>
          </OneJobCard>
        )}

        {step.kind === 'done' && (
          <OneJobCard actions={<Button onClick={() => void openFolder(step.folder)}>View chats</Button>}>
            <OneJobText>
              <p className="text-fg">Imported {chats(step.imported)}.</p>
              <Leftovers counts={step.counts} />
              <p>You can browse them in the Imported chats project, or start a chat there and ask about them.</p>
            </OneJobText>
          </OneJobCard>
        )}

        {step.kind === 'stopped' && (
          <OneJobCard actions={step.imported > 0
            ? <Button onClick={() => void openFolder(step.folder)}>View chats</Button>
            : <Button variant="secondary" onClick={onClose}>Close</Button>}>
            <OneJobText>
              <p className="text-fg">Stopped after {chats(step.imported)}.</p>
              <p>Import the same file again to add the rest.</p>
            </OneJobText>
          </OneJobCard>
        )}

        {step.kind === 'failed' && (
          <ErrorState
            title="The import stopped"
            explainer="Something went wrong while importing."
            details={step.detail}
            onRetry={() => (step.path ? void run(step.path, true) : void pick())}
            onReportBug={() => setReport({ surface: 'Importing chats', error: step.detail })}
            onDiagnose={() => setReport({ surface: 'Importing chats', error: step.detail, diagnose: true })}
          />
        )}
      </Dialog>
      <BugReportPopup open={!!report} onClose={() => setReport(null)} context={report ?? undefined} />
    </>
  );
}
