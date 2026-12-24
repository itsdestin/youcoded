import React, { useEffect, useState } from 'react';
import { Button } from './ui/Button';
import { AppIcon, ThemeMascot } from './Icons';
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
export function InitializingCover({ sessionId, onOpenTerminal, children }: {
  sessionId: string;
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

  // A start that hangs may simply have no internet; named only when the app's own check confirms it.
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    setOffline(false);
    if (!slow) return;
    let alive = true;
    Promise.resolve(window.claude?.network?.check?.())
      .then((r: { online?: boolean } | undefined) => { if (alive) setOffline(r?.online === false); })
      .catch(() => { /* benign: a failed check proves nothing, so the general words stay */ });
    return () => { alive = false; };
  }, [slow]);

  return (
    // z-10: below the glass chrome (z-20).
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-canvas">
      <ThemeMascot small={false} variant="idle" fallback={AppIcon} className="w-16 h-16 text-fg-dim mb-6 animate-pulse" />
      {unreadable ? (
        <div className="text-xs text-fg-muted text-center max-w-xs flex flex-col items-center gap-2" data-testid="startup-dialog-unreadable">
          <p className="text-sm text-fg-dim font-medium select-none">Claude Code is asking something</p>
          {unreadable.heading && <p className="text-fg-2">&ldquo;{unreadable.heading}&rdquo;</p>}
          <p>YouCoded can&rsquo;t show these options here. Answer it in terminal view.</p>
          <Button variant="secondary" size="sm" onClick={onOpenTerminal}>Answer in terminal view</Button>
        </div>
      ) : children}
      {/* Always here: a screen reader only hears changes inside a region it already knows. */}
      <div aria-live="polite">
        {slow && !unreadable && (
          <div className="mt-4 text-xs text-fg-muted text-center max-w-xs flex flex-col items-center gap-2">
            <p>{offline ? 'No internet connection.' : 'Something may be wrong. The terminal may show what it is waiting on.'}</p>
            {/* Switching to terminal view also clears the cover. */}
            <Button variant="secondary" size="sm" onClick={onOpenTerminal}>Check terminal view</Button>
          </div>
        )}
      </div>
    </div>
  );
}
