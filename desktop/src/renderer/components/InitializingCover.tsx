import React, { useEffect, useState } from 'react';
import { Button } from './ui/Button';
import BrailleSpinner from './BrailleSpinner';
import { useUnreadableStartupDialog } from '../state/startup-dialog-store';
import { onBufferReady } from '../hooks/terminal-registry';
import { isAndroid } from '../platform';

/** Terminal SILENCE before "Something may be wrong" (a working start keeps drawing). A cold Node
 *  start on a slow phone can be silent for several seconds. */
export const INIT_SLOW_WARNING_MS = 6000;
export const INIT_SLOW_WARNING_ANDROID_MS = 15000;

/**
 * Cover over a Claude Code session's chat until it starts. A startup dialog the app can't turn
 * into buttons is announced at once, in Claude Code's words, pointing to terminal view.
 */
export function InitializingCover({ sessionId, onOpenTerminal, children, over }: {
  sessionId: string;
  /** The chat's history is already on screen: the line sits under it instead of covering it. */
  over?: boolean;
  onOpenTerminal: () => void;
  /** The "Initializing session..." line, kept in App.tsx where an ast-grep rule pins it. */
  children: React.ReactNode;
}) {
  const unreadable = useUnreadableStartupDialog(sessionId);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const quietMs = isAndroid() ? INIT_SLOW_WARNING_ANDROID_MS : INIT_SLOW_WARNING_MS;
    let t: ReturnType<typeof setTimeout>;
    const restart = () => { clearTimeout(t); t = setTimeout(() => setSlow(true), quietMs); };
    setSlow(false);
    restart();
    // Terminal output restarts the clock and withdraws the hint.
    const unsub = onBufferReady((sid) => { if (sid === sessionId) { setSlow(false); restart(); } });
    return () => { clearTimeout(t); unsub(); };
  }, [sessionId]);

  return (
    // z-10: below the glass chrome (z-20).
    <div className={over ? 'absolute inset-x-0 bottom-24 z-10 mx-auto w-fit flex flex-col items-center bg-panel border border-edge-dim rounded-lg px-4 py-2' : 'absolute inset-0 z-10 flex flex-col items-center justify-center bg-canvas'}>
      {unreadable ? (
        <div className="text-xs text-fg-muted text-center max-w-xs flex flex-col items-center gap-2" data-testid="startup-dialog-unreadable">
          <p className="text-sm text-fg-dim font-medium select-none">Claude Code is asking something</p>
          {unreadable.heading && <p className="text-fg-2">&ldquo;{unreadable.heading}&rdquo;</p>}
          <p>YouCoded can&rsquo;t show these options here. Answer it in terminal view.</p>
          <Button variant="secondary" size="sm" onClick={onOpenTerminal}>Answer in terminal view</Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <BrailleSpinner size="sm" />
          {children}
        </div>
      )}
      {slow && !unreadable && (
        <div className="mt-4 text-xs text-fg-muted text-center max-w-xs flex flex-col items-center gap-2">
          <p>Something may be wrong. The terminal may show what it is waiting on.</p>
          {/* Switching to terminal view also clears the cover. */}
          <Button variant="secondary" size="sm" onClick={onOpenTerminal}>Check terminal view</Button>
        </div>
      )}
    </div>
  );
}
