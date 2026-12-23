import { useState } from 'react';
import { useScrollFade } from '../hooks/useScrollFade';
import { plainMessage } from '../utils/ipc-error';
import { Button, ErrorState, FoldRow, RowStatus, SectionLabel } from './ui';
import { RestoreDeletedFiles } from './mesh/RestoreDeletedFiles';

/** Held by the popup, so the log survives the wizard or edit form being up. */
export function useSyncLog() {
  const [logLines, setLogLines] = useState<string[]>([]);
  // A log that could not be read must not look empty.
  const [logError, setLogError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const load = async () => {
    try { setLogLines(await (window as any).claude.sync.getLog(30)); setLogError(null); }
    catch (e) { setLogError(plainMessage(e, 'The log did not come back.')); }
  };
  return { logLines, setLogLines, logError, showLog, setShowLog, load };
}

export function SyncLogSection({ log }: { log: ReturnType<typeof useSyncLog> }) {
  const { logLines, logError, showLog, setShowLog, load } = log;
  const logScrollRef = useScrollFade<HTMLDivElement>();
  return (
    <div>
    <SectionLabel className="mb-2">History</SectionLabel>
    <RestoreDeletedFiles />{/* design-2 S-3: phones only; renders nothing elsewhere */}
    <FoldRow
      title="Sync log"
      open={showLog}
      onToggle={(next) => { setShowLog(next); if (next) void load(); }}
    >
        <div>
          {logError && (
            <ErrorState
              variant="inline"
              message={`Couldn't load the sync log: ${logError}`}
              onRetry={() => { void load(); }}
            />
          )}
          {logLines.length === 0 ? (
            !logError && <div className="text-2xs text-fg-muted px-2 py-3">No sync log entries yet.</div>
          ) : (
            // Two boxes: the scroll-fade mask would fade the border too.
            <div className="rounded-lg bg-inset/40 border border-edge-dim overflow-hidden">
            <div ref={logScrollRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none max-h-48">
              <pre className="text-3xs text-fg-dim font-mono px-2 py-2 whitespace-pre-wrap break-all leading-relaxed">
                {logLines.map((line, i) => {
                  try {
                    const entry = JSON.parse(line);
                    const levelDot = entry.level === 'ERROR' ? 'bg-red-400'
                      : entry.level === 'WARN' ? 'bg-amber-500'
                      : null;
                    return (
                      <div key={i} className="py-0.5">
                        <span className="text-fg-muted">{entry.ts?.slice(11) || ''} </span>
                        <span className="text-fg-2">{levelDot ? <RowStatus dotClassName={levelDot}>[{entry.level}]</RowStatus> : `[${entry.level}]`}</span>{' '}
                        <span className="text-fg-dim">{entry.msg}</span>
                      </div>
                    );
                  } catch {
                    return <div key={i} className="py-0.5">{line}</div>;
                  }
                })}
              </pre>
            </div>
            </div>
          )}
          <Button
            variant="secondary"
            onClick={() => { void load(); }}
            className="w-full mt-1.5"
          >
            Refresh
          </Button>
        </div>
    </FoldRow>
    </div>
  );
}
