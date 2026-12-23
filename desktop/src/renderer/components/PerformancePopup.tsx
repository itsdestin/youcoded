import { useState } from 'react';
import { useEscClose } from '../hooks/use-esc-close';
import { useSaveNotice } from '../hooks/useSaveNotice';
import type { ExplainerSection } from './SettingsExplainer';
import { ReduceEffectsRow } from './appearance/ReduceEffectsRow';
import { Button, Callout, CARD_LEVEL_1, Dialog, FoldRow, SectionLabel, Toggle, SettingRow } from './ui';

const PERFORMANCE_EXPLAINER: { intro: string; sections: ExplainerSection[] } = {
  intro:
    "Your laptop has more than one graphics chip (GPU). YouCoded uses " +
    "the more powerful one by default for smoother chat, terminal scrolling, " +
    "and theme effects. If your laptop runs hot or your battery drains " +
    "faster than you'd like, you can switch to power-saving mode here — but " +
    "most slowness comes down to which graphics chip is used, so try this " +
    "before reaching for other settings.",
  sections: [
    {
      heading: 'Why YouCoded uses the faster graphics chip',
      paragraphs: [
        "The power-saving graphics chip is part of your main processor: they share memory and cooling. " +
        "When it works hard, everything else slows down too. So weak graphics " +
        "often shows up as both a choppy screen AND a slow computer.",
        "YouCoded also draws more at once than most apps: each " +
        "chat session has its own terminal, themes can include animated " +
        "wallpapers and blur effects, and the chat history scrolls smoothly. " +
        "If your laptop has a separate, faster graphics chip, that work belongs " +
        "there — it has its own memory and cooling and won't compete with " +
        "everything else your device is doing.",
      ],
    },
    {
      heading: 'Other places to look for power savings',
      bullets: [
        { term: 'Themes', text: "Pick a theme without see-through or blurred panels, or turn on Reduce visual effects above — the biggest savings after this switch." },
        { term: 'Close unused sessions', text: 'Each session uses memory and a terminal, even when idle.' },
        { term: 'Windows', text: 'Settings → System → Display → Graphics → add YouCoded.exe → set "High performance" or "Power saving" per app. The OS setting overrides this toggle.' },
        { term: 'macOS', text: 'Apple Silicon switches automatically. On Intel Macs, System Settings → Battery → "Automatic graphics switching" controls this globally.' },
        { term: 'Linux (NVIDIA Optimus)', text: "Use prime-run or set __NV_PRIME_RENDER_OFFLOAD=1 when launching YouCoded. The switch on this screen alone doesn't reach NVIDIA's graphics software." },
      ],
    },
    {
      heading: 'Why a restart is needed',
      paragraphs: [
        "YouCoded picks its graphics chip when it starts. It can't switch while " +
        "it is running, so the change takes effect after a restart.",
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
            <ReduceEffectsRow checked={reducedEffects} onChange={setReducedEffects} />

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
                Use the power-saving graphics chip instead of the faster one. Saves battery, but animations may stutter.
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
