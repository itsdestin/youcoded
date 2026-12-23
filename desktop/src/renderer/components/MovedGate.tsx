import { useEffect, useState, type ReactNode } from 'react';
import { AppIcon, ThemeMascot } from './Icons';
import type { SessionProvider } from '../../shared/types';
import { Button } from './ui';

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

function Gate({ title, detail, children }: { title: string; detail?: string; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-canvas px-6">
      <ThemeMascot small={false} variant="idle" fallback={AppIcon} className="w-16 h-16 text-fg-dim mb-6" />
      <p className={`text-sm text-fg font-medium ${detail ? 'mb-1' : 'mb-6'}`}>{title}</p>
      {detail && <p className="text-xs text-fg-muted mb-6 max-w-sm text-center">{detail}</p>}
      <div className="flex gap-3">{children}</div>
    </div>
  );
}

export default function MovedGate({ device, onExit, onResume, canResume = true }: Props) {
  return (
    <Gate
      title={`This session was taken over on ${device ?? 'another device'}.`}
      detail="Claude Code ended here when the conversation moved. You can resume it on this device, or close it out."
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

/** The same cover for a chat that crashed or could not start. `talked`: there is a conversation to reopen. */
export function EndedGate({ talked, provider, onClose, onAgain }: { talked: boolean; provider?: SessionProvider; onClose: () => void; onAgain: () => void }) {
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
  return (
    <Gate title={offline ? 'No internet connection.' : 'Session ended unexpectedly.'}>
      <Button variant="secondary" size="lg" onClick={onClose}>
        Close
      </Button>
      <Button size="lg" onClick={onAgain}>
        {talked ? 'Resume' : 'Try again'}
      </Button>
    </Gate>
  );
}
