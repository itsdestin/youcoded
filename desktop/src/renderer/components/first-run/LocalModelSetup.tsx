import { useEffect, useRef, useState } from 'react';
import type { CuratedModel, DownloadProgress, FitEstimate, QuantOption } from '../../../shared/model-manager-types';
import { LocalModelBrowser, RepoCard } from '../LocalModelBrowser';
import { Button, ErrorState, LoadingState, SectionLabel } from '../ui';
import { LocalAppConnect } from './LocalAppConnect';

/**
 * "Use a local model" in first-run setup: one suggested model, the full list one press away,
 * always offered (warns on a small computer), or use a model app already running. It reuses
 * the Local models row and browser so setup and Settings cannot drift; a download from either
 * finishes setup.
 */

type QuantWithFit = QuantOption & { fit: FitEstimate };

export interface LocalSetupInfo {
  suggested: CuratedModel;
}

const PILL = 'px-6 py-3 rounded-full font-semibold text-base w-full';

export function LocalModelSetup({ onBack }: { onBack: () => void }) {
  const [info, setInfo] = useState<LocalSetupInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<'suggested' | 'browse' | 'connect'>('suggested');
  const [expanded, setExpanded] = useState(false);
  const [downloads, setDownloads] = useState<Record<string, DownloadProgress>>({});
  const quantOptsByKeyRef = useRef<Record<string, QuantWithFit>>({});

  useEffect(() => {
    let alive = true;
    setFailed(false);
    Promise.resolve((window as any).claude?.firstRun?.localSetup?.())
      .then((i: LocalSetupInfo | null | undefined) => { 
        if (!alive) return;
        if (i?.suggested) setInfo(i);
        else setFailed(true);
      })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [attempt]);

  useEffect(() => {
    const off = window.claude?.models?.onDownloadProgress?.((p: DownloadProgress) => {
      setDownloads((prev) => ({ ...prev, [p.downloadId]: p }));
    });
    return () => { if (typeof off === 'function') off(); };
  }, []);

  if (view === 'connect') return <LocalAppConnect onBack={() => setView('suggested')} />;

  if (view === 'browse') {
    return (
      <div className="w-full flex flex-col items-center gap-4">
        <p className="text-base font-medium text-fg text-center">Choose a model</p>
        <div className="w-full text-left">
          <LocalModelBrowser setup />
        </div>
        <Button variant="secondary" onClick={() => setView('suggested')} className={PILL}>
          Back
        </Button>
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col items-center gap-4">
      <div className="text-center">
        <p className="text-base font-medium text-fg">Run a model on this computer</p>
        <p className="mt-1 text-sm text-fg-dim leading-relaxed">
          No account needed. Your chats are answered right here, on this computer.
          It is slower and makes more mistakes than paid assistants.
        </p>
      </div>

      {failed ? (
        <ErrorState variant="inline" message="Couldn't load the suggested model." onRetry={() => setAttempt((n) => n + 1)} />
      ) : !info ? (
        <LoadingState what="this computer" verb="Checking" />
      ) : (
        <>
          {/* On a small computer the row's amber fit line is the warning. */}
          <div className="w-full text-left">
            <SectionLabel className="mb-2">Suggested for this computer</SectionLabel>
            <RepoCard
              repo={info.suggested.hfRepo}
              label={info.suggested.label}
              sub={info.suggested.notes}
              preferredQuant={info.suggested.quantDefault}
              autoResolve
              offlineNotice
              downloads={downloads}
              quantOptsByKeyRef={quantOptsByKeyRef}
              expanded={expanded}
              onToggle={() => setExpanded((e) => !e)}
            />
          </div>
        </>
      )}

      <div className="flex flex-col items-stretch gap-3 w-full">
        <Button variant="secondary" onClick={() => setView('browse')} className={PILL}>
          Choose a different model
        </Button>
        <Button variant="secondary" onClick={() => setView('connect')} className={PILL}>
          Use an app on this computer
        </Button>
        <Button variant="secondary" onClick={onBack} className={PILL}>
          Back
        </Button>
      </div>
    </div>
  );
}
