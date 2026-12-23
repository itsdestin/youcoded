import { useState } from 'react';
import { createPortal } from 'react-dom';
import { usePerformanceConfig } from '../hooks/usePerformanceConfig';
import PerformancePopup from './PerformancePopup';
import { SettingRow } from './ui';
import { useScreenOpen } from '../shoot-mode';
import { useTheme } from '../state/theme-context';

// Performance settings row plus popup, on every computer: someone whose app feels slow looks here first, so
// Reduce visual effects is in it (the same switch as Appearance). The graphics choice shows only with two or
// more graphics chips. The hook lives here so the row's label and the popup's toggle share one state.
export default function PerformanceButton() {
  const cfg = usePerformanceConfig();
  const { reducedEffects, setReducedEffects } = useTheme();
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/performance', () => setOpen(true)); // photo-only build: `shoot` opens it by name

  if (!cfg.loaded) return null;

  // Reads the saved preference, though it applies only after a restart.
  const stateLabel = cfg.multiGpuDetected
    ? (cfg.saved ? 'Power saving' : 'Faster graphics chip')
    : (reducedEffects ? 'Reduced visual effects' : 'Full visual effects');

  return (
    <>
      <SettingRow
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="4" width="16" height="16" rx="2" />
            <rect x="9" y="9" width="6" height="6" />
            <line x1="9" y1="2" x2="9" y2="4" />
            <line x1="15" y1="2" x2="15" y2="4" />
            <line x1="9" y1="20" x2="9" y2="22" />
            <line x1="15" y1="20" x2="15" y2="22" />
            <line x1="2" y1="9" x2="4" y2="9" />
            <line x1="2" y1="15" x2="4" y2="15" />
            <line x1="20" y1="9" x2="22" y2="9" />
            <line x1="20" y1="15" x2="22" y2="15" />
          </svg>
        }
        title="Performance"
        description={`${stateLabel}${cfg.needsRestart ? ' · restart pending' : ''}`}
        onClick={() => setOpen(true)}
      />

      {/* Portal: SettingsPanel's transform would otherwise contain the fixed popup. */}
      {open && createPortal(
        <PerformancePopup
          onClose={() => setOpen(false)}
          reducedEffects={reducedEffects}
          setReducedEffects={setReducedEffects}
          graphicsChoice={cfg.multiGpuDetected}
          saved={cfg.saved}
          gpuList={cfg.gpuList}
          needsRestart={cfg.needsRestart}
          setPreferPowerSaving={cfg.setPreferPowerSaving}
          restart={cfg.restart}
        />,
        document.body,
      )}
    </>
  );
}
