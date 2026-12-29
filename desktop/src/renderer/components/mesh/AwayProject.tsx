// A project that is only on the person's other devices: the window that turns sync on for it, and the Projects page of a device that has none of its own.
import { useEffect, useRef, useState } from 'react';
import type { MeshFetchFacts, MeshFetchFailure, MeshOtherProject } from '../../../shared/mesh-devices-types';
import { awayDevice } from '../../state/away-projects';
import { dismissCopy, type CopyView } from '../../state/project-copy';
import { Button, Dialog, ErrorState, Pill, SectionLabel, Tooltip } from '../ui';
import { ChevronDown } from '../project-view/ProjectHero';
import { BigViewer } from './BigFile';
import { SameProjectCard } from './SameProjectCard';
import { CopyConfirmCard } from './TalkOnlyOffer';
import { copyFacts, earlyRefusal, startCopy } from './project-copy-actions';
import { copyFailure } from './project-copy-failure';
import { copyWords as CW, sameProjectWords, watchWords } from './mesh-words';
import { useReach } from './reach';
import { awayFile, awayWait, stopAway } from './away-ring';

/** How soon the other device is asked again while it is off. */
const AGAIN_MS = 4_000;

export function AwayProjectWindow({ project, onClose }: { project: MeshOtherProject; onClose: () => void }) {
  const [facts, setFacts] = useState<MeshFetchFacts | null>(null);
  // a copy of this project that ended badly is told here, where Try again is
  const [error, setError] = useState<MeshFetchFailure | undefined>();
  const [asked, setAsked] = useState(0);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (project.filesNotHere) return;
    let live = true; let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => {
      void copyFacts({ chatId: project.chatId }).then((r) => {
        if (!live) return;
        if (r.ok) { setFacts(r.facts); setError(undefined); return; }
        setError(r.failure);
        if (r.failure.reason === 'holder-offline') timer = setTimeout(ask, AGAIN_MS);
      });
    };
    ask();
    return () => { live = false; clearTimeout(timer); };
  }, [project.chatId, asked]);
  const reach = useReach();
  const offline = error?.reason === 'holder-offline' || (!facts && !project.available);
  const reload = (): void => { dismissCopy(project.chatId); setError(undefined); setAsked((n) => n + 1); };
  const go = async (existing?: 'combine' | 'apart'): Promise<void> => {
    if (!facts) return;
    setBusy(true); setError(undefined);
    dismissCopy(project.chatId);
    const started = await startCopy(project.chatId, facts, existing);
    const early = started.ok ? earlyRefusal(project.chatId, started.job) : null;
    if (started.ok && !early) { onClose(); return; }
    if (early) dismissCopy(project.chatId);
    if (alive.current) { setBusy(false); setError(early ?? (started.ok ? undefined : started.failure)); }
  };
  if (project.filesNotHere) {
    return (
      <Dialog open onClose={onClose} size="panel" title={project.name} screen="chat/project-copy">
        <p className="text-sm text-fg-muted p-4">{CW.notOnIphone}</p>
      </Dialog>
    );
  }
  const holder = facts?.holderName ?? project.devices.find((d) => d.online)?.name ?? project.devices[0]?.name ?? null;
  if (facts?.existing) {
    const f = error ? copyFailure(error, holder) : null;
    return (
      <Dialog open onClose={onClose} busy={busy} size="panel" title={sameProjectWords.title} screen="chat/project-copy">
        <SameProjectCard name={facts.name} device={holder ?? CW.anotherDevice} copying busy={busy} onYes={() => void go('combine')} onNo={() => void go('apart')}
          error={f ? (f.message ? { message: f.message, onRetry: reload } : { title: f.title!, explainer: f.explainer!, onRetry: reload }) : undefined} />
      </Dialog>
    );
  }
  const on = project.devices.filter((d) => d.online);
  // what the list already knows fills the words at once; the sizes wait for the answer
  // WHY the list's devices are added: a quick answer ends before every holder is heard, and the sentence must not say "only on" one of two
  const known = on.map((d) => d.name);
  const shown = facts ? { ...facts, holderNames: [...new Set([...(facts.holderNames ?? []), ...known])] } : { chat: project.chatId, holderName: holder, holderNames: (on.length ? on : project.devices).map((d) => d.name), name: project.name, needBytes: 0, freeBytes: 0, enough: true, approx: false } as MeshFetchFacts;
  return (
    <Dialog open onClose={onClose} busy={busy} size="panel" title={CW.confirmTitle} screen="chat/project-copy">
      <CopyConfirmCard facts={shown} sizing={!facts} offHint={!offline ? undefined : reach === 'offline' ? watchWords.offlineHere : reach !== 'known' ? CW.unavailableHint : holder ? CW.offHint(holder) : CW.offHintUnnamed}
        busy={busy} waiting={false} error={offline ? undefined : error} onGo={() => void go()} onCancel={onClose} onRetry={reload} />
    </Dialog>
  );
}

/** The Projects page of a device with no projects of its own, showing one that is elsewhere. */
export function AwayProjectPage({ project, copy, onSwitch, onTurnOn, onAdd }: { project: MeshOtherProject; copy: CopyView | undefined; onSwitch: () => void; onTurnOn: () => void; onAdd: () => void }) {
  const coming = copy && copy.phase !== 'failed' && copy.phase !== 'stopped' ? copy : null;
  const f = copy?.phase === 'failed' && copy.failure ? copyFailure(copy.failure, copy.holderName) : null;
  const offName = project.devices[0]?.name;
  const reach = useReach();
  const why = reach === 'offline' ? watchWords.offlineHere : reach === 'known' && offName ? CW.offHint(offName) : null;
  const enable = <Button size="lg" onClick={onTurnOn} disabled={!project.available}>Enable sync</Button>;
  return (
    <div className="w-full max-w-[1100px] mx-auto px-2 sm:px-4 pt-4 flex-1 flex flex-col gap-3 sm:gap-4 min-h-0">
      <div className="layer-surface p-3 sm:p-5 flex flex-col gap-3 sm:gap-4" data-guide-anchor="project-hero">
        <div>
          <SectionLabel className="mb-1.5">Project</SectionLabel>
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" onClick={onSwitch} aria-label={`${project.name}, switch project`} className="flex items-center gap-2 text-left">
              <span className="text-2xl font-semibold text-fg leading-tight break-words">{project.name}</span>
              <ChevronDown size={18} />
            </button>
            <Pill tone="neutral" dot>Only on {awayDevice(project)}</Pill>
          </div>
        </div>
      </div>
      {/* The card only names the project; what to do about it sits in the page below. */}
      <div className="flex-1 flex flex-col items-center justify-center gap-4 py-8 px-4 text-center">
        {coming ? (
          <div className="flex flex-col items-center gap-1">
            <BigViewer file={awayFile(coming)} onStop={() => stopAway(coming)} />
            {awayWait(coming) && <span className="text-xs text-fg-muted">{awayWait(coming)}</span>}
          </div>
        ) : (
          <>
            {f && <div className="w-full max-w-md text-left">{f.message ? <ErrorState message={f.message} onRetry={onTurnOn} /> : <ErrorState title={f.title} explainer={f.explainer} onRetry={onTurnOn} />}</div>}
            <p className="text-sm text-fg-muted max-w-sm">{project.filesNotHere ? CW.notOnIphone : 'This project is not synced to this device. Enable sync, or create a new project.'}</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <Button variant="secondary" size="lg" onClick={onAdd}>Create a new project</Button>
              {project.filesNotHere ? null : !project.available && why ? <Tooltip text={why} anchorToParent tapOpens>{enable}</Tooltip> : enable}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
