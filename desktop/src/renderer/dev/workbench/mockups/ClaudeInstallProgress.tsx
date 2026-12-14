// ClaudeInstallProgress.tsx — three designs for the progress of Claude Code's first download on a phone (the card that
// today says only "Installing Claude Code…" with a spinner), for Destin to pick on a live deck.
//
// WHY (Destin, 2026-12-13: "i thought we had previously decided to include a progress bar for hte claude code install?"
// then "please review other loading/download indicators elsewhere in the app, and help me prep a progress bar for this
// download"). Built only from parts the app already ships: setup's own card and gradient bar (brand.css brand-card,
// brand-track, brand-bar-fill), the shared StatusStrip and ProgressBar the app's other downloads use (voice, local
// models, the browser, updates). Each pane plays the real stages on a loop, sped up: getting ready (~19 s on Destin's
// iPhone), downloading (~21 s), opening sign-in (~2 s). Nothing is downloaded.
import React, { useEffect, useState } from 'react';
import { ProgressBar, StatusStrip } from '../../../components/ui';

export type InstallDesign = 'brand-bar' | 'steps' | 'strip';

/** One loop of the three stages, sped up to 9 s so a pane shows all of them. */
const LOOP_MS = 9000;
type Stage = 'ready' | 'download' | 'opening';
function useFakeInstall(): { stage: Stage; percent: number; mb: number } {
  const [t, setT] = useState(0);
  useEffect(() => {
    const start = performance.now();
    // Ticks only while the deck tab is showing (performance rule 2: hidden means idle).
    const id = window.setInterval(() => { if (!document.hidden) setT(((performance.now() - start) % LOOP_MS) / LOOP_MS); }, 120);
    return () => window.clearInterval(id);
  }, []);
  // Getting ready takes the first 45% of the time but only 30% of the bar (nothing measures it); the download fills
  // the bar from its real size; opening sign-in is the last moment.
  if (t < 0.45) return { stage: 'ready', percent: (t / 0.45) * 30, mb: 0 };
  if (t < 0.92) { const d = (t - 0.45) / 0.47; return { stage: 'download', percent: 30 + d * 68, mb: Math.round(d * 127) }; }
  return { stage: 'opening', percent: 100, mb: 127 };
}

const LINE: Record<Stage, string> = {
  ready: 'Getting ready…',
  download: 'Downloading Claude Code…',
  opening: 'Opening sign-in…',
};

function BrandBar({ percent }: { percent: number }) {
  return (
    <div className="brand-track w-full" role="progressbar" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100}>
      <div className="brand-bar-fill transition-all duration-500" style={{ width: `${Math.max(4, percent)}%` }} />
    </div>
  );
}

function Tick({ done, active }: { done: boolean; active: boolean }) {
  if (done) return <span aria-hidden className="w-4 h-4 rounded-full bg-accent text-on-accent text-3xs flex items-center justify-center">✓</span>;
  return <span aria-hidden className={`w-4 h-4 rounded-full border ${active ? 'border-accent' : 'border-edge'}`} />;
}

/** One design, in the setup screen's card, at phone width. */
export function ClaudeInstallDesign({ design }: { design: InstallDesign }) {
  const { stage, percent, mb } = useFakeInstall();
  const card = 'brand-card w-full p-6 flex flex-col gap-3';
  if (design === 'brand-bar') {
    // A: setup's own gradient bar under one line that names the stage; MB only while downloading.
    return (
      <div className="brand-surface relative min-h-[260px] p-4"><div className={card}>
        <p className="text-sm text-fg">{LINE[stage]}</p>
        <BrandBar percent={percent} />
        <p className="text-xs text-fg-muted">{stage === 'download' ? `${mb} of 127 MB · only the first time` : 'Only the first time. Your browser opens to sign in after.'}</p>
      </div></div>
    );
  }
  if (design === 'steps') {
    // B: the three stages as a short list; the stage under way carries the bar.
    const order: Stage[] = ['ready', 'download', 'opening'];
    const at = order.indexOf(stage);
    const label: Record<Stage, string> = { ready: 'Getting ready', download: 'Downloading Claude Code', opening: 'Opening sign-in' };
    return (
      <div className="brand-surface relative min-h-[260px] p-4"><div className={card}>
        {order.map((s, i) => (
          <div key={s} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2.5">
              <Tick done={i < at} active={i === at} />
              <span className={`text-sm ${i <= at ? 'text-fg' : 'text-fg-muted'}`}>{label[s]}</span>
              {s === 'download' && i === at && <span className="ml-auto text-xs text-fg-muted tabular-nums">{mb} of 127 MB</span>}
            </div>
            {i === at && s !== 'opening' && <div className="pl-6"><BrandBar percent={s === 'ready' ? (percent / 30) * 100 : ((percent - 30) / 68) * 100} /></div>}
          </div>
        ))}
        <p className="text-xs text-fg-muted">Only the first time.</p>
      </div></div>
    );
  }
  // C: the app's download strip (local models, voice): the status line with the thin bar and a percent beside it.
  return (
    <div className="brand-surface relative min-h-[260px] p-4"><div className={card}>
      <StatusStrip tone="busy" className="w-full" detail={stage === 'download' ? `About ${Math.max(1, Math.round((1 - (percent - 30) / 68) * 21))} seconds left. Only the first time.` : 'Only the first time. Your browser opens to sign in after.'}>
        <span className="flex flex-col gap-1.5">
          <span>{LINE[stage]}</span>
          <ProgressBar percent={percent} showLabel aria-label="Installing Claude Code" />
        </span>
      </StatusStrip>
    </div></div>
  );
}
