import { useState } from 'react';
import { useEscClose } from '../hooks/use-esc-close';
import { useSaveNotice } from '../hooks/useSaveNotice';
import type { ExplainerSection } from './SettingsExplainer';
import { ReduceEffectsRow } from './appearance/ReduceEffectsRow';
import { Button, Callout, CARD_LEVEL_1, Dialog, FoldRow, SectionLabel, Toggle, SettingRow } from './ui';

const PERFORMANCE_EXPLAINER: { intro: string; sections: ExplainerSection[] } = {
  intro:
    "Your laptop has more than one graphics processor (GPU). YouCoded uses " +
    "the more powerful one by default for smoother chat, terminal scrolling, " +
    "and theme effects. If your laptop runs hot or your battery drains " +
    "faster than you'd like, you can switch to power-saving mode here — but " +
    "most performance issues actually trace back to GPU choice, so try this " +
    "before reaching for other settings.",
  sections: [
    {
      heading: 'Why YouCoded uses the discrete GPU',
      paragraphs: [
        "Integrated GPUs share system memory and thermal budget with your CPU. " +
        "When the integrated GPU works hard, your CPU slows down too — they're " +
        "physically the same chip and they share the cooling system. So a slow " +
        "GPU often shows up as both slow rendering AND a slow CPU.",
        "YouCoded also runs more concurrent visual work than most apps: each " +
        "chat session has its own terminal, themes can include animated " +
        "wallpapers and blur effects, and the chat history scrolls smoothly. " +
        "On a laptop with a discrete GPU, that work belongs on the discrete " +
        "card — it has its own memory and cooling and won't compete with " +
        "everything else your device is doing.",
      ],
    },
    {
      heading: 'Other places to look for power savings',
      bullets: [
        { term: 'Themes', text: "Pick a theme without glassmorphism / blur, or turn on Reduce visual effects above — biggest GPU savings after this toggle." },
        { term: 'Close unused sessions', text: 'Each session uses memory and a terminal, even when idle.' },
        { term: 'Windows', text: 'Settings → System → Display → Graphics → add YouCoded.exe → set "High performance" or "Power saving" per app. The OS setting overrides this toggle.' },
        { term: 'macOS', text: 'Apple Silicon switches automatically. On Intel Macs, System Settings → Battery → "Automatic graphics switching" controls this globally.' },
        { term: 'Linux (NVIDIA Optimus)', text: "Use prime-run or set __NV_PRIME_RENDER_OFFLOAD=1 when launching YouCoded. Chromium's switch alone doesn't reach the NVIDIA driver." },
      ],
    },
    {
      heading: 'Why a restart is needed',
      paragraphs: [
        "Graphics binding is set when YouCoded launches. Toggling at runtime " +
        "would require throwing away the current GPU context and reinitializing " +
        "every window, which Electron doesn't support. Restart is the clean path.",
      ],
    },
  ],
};

interface Props {
  onClose: () => void;
  reducedEffects: boolean;
  setReducedEffects: (next: boolean) => void;
  /** Two or more graphics chips: only then is there a chip to choose. */
  graphicsChoice: boolean;
  saved: boolean;
  gpuList: string[];
  needsRestart: boolean;
  setPreferPowerSaving: (value: boolean) => Promise<void>;
  restart: () => Promise<void>;
}

// State is owned by the parent PerformanceButton so the row's label and the toggle stay in sync.
export default function PerformancePopup({
  onClose, reducedEffects, setReducedEffects, graphicsChoice, saved, gpuList, needsRestart, setPreferPowerSaving, restart,
}: Props) {
  useEscClose(true, onClose);
  const [restarting, setRestarting] = useState(false);

  // A failed save is said here beside the toggle; usePerformanceConfig already reverts it.
  const { run, notice } = useSaveNotice(true);
  const handleToggle = () => {
    void run('power', 'the power saving setting', () => setPreferPowerSaving(!saved), () => { /* the hook already reverted */ }, handleToggle);
  };

  const handleRestart = async () => {
    setRestarting(true);
    try {
      await restart();
    } catch {
      // On remote browsers the WebSocket disconnect rejects the call.
    } finally {
      // Always reset: a restart can be cancelled (an unsaved Office document holds the quit).
      setRestarting(false);
    }
  };

  return (
    <>
      <Dialog screen="settings/performance" open onClose={onClose} title="Performance" size="panel">
            <div className={`${CARD_LEVEL_1} p-3`}>
              <ReduceEffectsRow checked={reducedEffects} onChange={setReducedEffects} />
            </div>

            {graphicsChoice && <>
            <section>
            <SectionLabel className="mb-2">Graphics</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
              <div>
              <SettingRow
                header
                variant="item"
                title="Prefer power saving"
                onClick={handleToggle}
                control={
                  <Toggle
                    checked={saved}
                    onChange={handleToggle}
                    aria-label="Prefer power saving"
                  />
                }
              />
              {notice('power', 'mt-2')}
              <p className="text-3xs text-fg-muted leading-relaxed">
                Use the integrated GPU instead of the discrete one. Saves battery, but UI animations may stutter.
                {gpuList.length > 0 && <><br />Detected: {gpuList.join(', ')}</>}
              </p>
              </div>

              {needsRestart && (
                <Callout
                  tone="info"
                  actions={
                    <Button type="button" size="sm" onClick={handleRestart} disabled={restarting}>
                      {restarting ? 'Restarting…' : 'Restart now'}
                    </Button>
                  }
                >
                  Restart YouCoded to apply.
                </Callout>
              )}

            </div>
            </section>

            <section>
              <SectionLabel className="mb-2">How GPU choice works</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                <p className="text-xs text-fg-2 leading-relaxed">{PERFORMANCE_EXPLAINER.intro}</p>
                {PERFORMANCE_EXPLAINER.sections.map((section, i) => (
                  <FoldRow key={i} title={section.heading}>
                    <div className="px-1 space-y-2">
                      {section.paragraphs?.map((p, j) => (
                        <p key={j} className="text-xs text-fg-2 leading-relaxed">{p}</p>
                      ))}
                      {section.bullets && (
                        <ul className="space-y-1.5">
                          {section.bullets.map((b, j) => (
                            <li key={j} className="text-xs text-fg-2 leading-relaxed pl-3 relative before:content-['•'] before:absolute before:left-0 before:text-fg-faint">
                              {b.term && <span className="font-semibold text-fg">{b.term}</span>}
                              {b.term && ' — '}
                              {b.text}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </FoldRow>
                ))}
              </div>
            </section>
            </>}
      </Dialog>
    </>
  );
}
