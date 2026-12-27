import { useEffect, useState, type ReactNode } from 'react';
import { AppIcon, ThemeMascot } from './Icons';
import type { SessionProvider } from '../../shared/types';
import { Button } from './ui';
import { FoldRow } from './ui/FoldRow';
import { BugReportPopup } from './development/BugReportPopup';

// Shown when another device took over a session: the local CC session is destroyed but its
// tab stays and shows this. A page, not a timeline marker, because SESSION_REMOVE wipes the
// chat state, and a dead session in the normal view could be re-opened or not removed. z-10
// stays below the glass chrome (z-20) so the header stays reachable.

interface Props {
  device?: string;
  onExit: () => void;
  onResume: () => void;
  // Resume would run on the host from a remote browser, so the caller hides it there.
  canResume?: boolean;
}

function Gate({ title, detail, below, buddy, children }: { title: string; detail?: string; below?: ReactNode; buddy?: boolean; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-canvas px-6">
      {buddy && <ThemeMascot small={false} variant="idle" fallback={AppIcon} className="w-16 h-16 text-fg-dim mb-6" />}
      <p className={`text-sm text-fg font-medium ${detail ? 'mb-1' : 'mb-6'}`}>{title}</p>
      {detail && <p data-testid="gate-detail" className="text-xs text-fg-muted mb-6 max-w-sm text-center">{detail}</p>}
      <div className="flex flex-wrap justify-center gap-3">{children}</div>
      {below}
    </div>
  );
}

export default function MovedGate({ device, onExit, onResume, canResume = true }: Props) {
  return (
    <Gate
      title={`This session was taken over on ${device ?? 'another device'}.`}
      detail="This chat stopped here when it moved. You can resume it on this device, or close it out."
    >
      <Button variant="secondary" size="lg" onClick={onExit} className="py-1.5">
        Exit session
      </Button>
      {canResume && (
        <Button size="lg" onClick={onResume} className="py-1.5">
          Resume on this device
        </Button>
      )}
    </Gate>
  );
}

/** A report on a chat that ended by itself. Screen text of a chat that had talked may be the conversation, so only a
 *  start that failed sends it along. */
export function EndedReport({ open, onClose, talked, said }: { open: boolean; onClose: () => void; talked: boolean; said?: string }) {
  return <BugReportPopup open={open} onClose={onClose} context={{ surface: 'Chat', ...(said && !talked ? { error: said } : {}) }} />;
}

/** The same cover for a chat that crashed or could not start. `talked`: there is a conversation to reopen. */
export function EndedGate({ talked, provider, said, failed, onClose, onAgain }: { talked: boolean; provider?: SessionProvider; said?: string; /** It never started at this launch: said instead of "ended". */ failed?: string; onClose: () => void; onAgain: () => void }) {
  // A chat that never started may simply have had no internet. Said only when the app's own connection
  // check confirms it (docs/error-message-standards.md), in the No internet card's words. Only for the chats
  // that need it: a local model or a plain terminal works offline, so its failure is something else.
  const needsInternet = !provider || provider === 'claude' || provider === 'antigravity';
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (talked || !needsInternet) return;
    let alive = true;
    Promise.resolve(window.claude?.network?.check?.())
      .then((r: { online?: boolean } | undefined) => { if (alive) setOffline(r?.online === false); })
      .catch(() => { /* benign: a failed check proves nothing, so the general words stay */ });
    return () => { alive = false; };
  }, [talked, needsInternet]);
  const [reporting, setReporting] = useState(false);
  return (
    <Gate
      buddy
      title={failed ?? (offline ? 'No internet connection.' : 'Session ended unexpectedly.')}
      // The cover hides the terminal, so the program's own reason is carried onto it.
      below={said && (
        <FoldRow className="mt-4 w-full max-w-sm" title="Details">
          <p className="text-2xs text-fg-2 font-mono whitespace-pre-wrap break-all select-text max-h-40 overflow-y-auto scroll-mask">{said}</p>
        </FoldRow>
      )}
    >
      {!failed && <Button variant="secondary" size="lg" onClick={() => setReporting(true)}>
        Report bug
      </Button>}
      <Button variant="secondary" size="lg" onClick={onClose}>
        Close
      </Button>
      <Button size="lg" onClick={onAgain}>
        {talked && !failed ? 'Resume' : 'Try again'}
      </Button>
      <EndedReport open={reporting} onClose={() => setReporting(false)} talked={talked} said={said} />
    </Gate>
  );
}
