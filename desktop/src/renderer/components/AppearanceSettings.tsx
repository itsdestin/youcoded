// Settings → Appearance: the row and the popup that holds ThemeScreen.
import React, { useState, useCallback } from 'react';
import ThemeScreen from './ThemeScreen';
import { InfoIconButton } from './SettingsExplainer';
import { useTheme } from '../state/theme-context';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { useGuideReset } from './guide/guide-events';
import { Dialog, SettingRow } from './ui';

/** Compact "Appearance" row — opens ThemeScreen in a centered popup modal */
export default function ThemeButton({ onSendInput, onRunCommand, onOpenMarketplace, onPublishTheme }: { onSendInput?: (text: string) => void; onRunCommand?: (command: string) => void; onOpenMarketplace?: () => void; onPublishTheme?: (slug: string) => void }) {
  const { activeTheme } = useTheme();
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/appearance', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // The first-run tour moving on closes this dialog (guide-events.ts).
  useGuideReset(useCallback(() => setOpen(false), []));
  // ThemeScreen fills this Dialog but does not own it, so it cannot reach the
  // shell's header. Both view flags live here and drive title/onBack; the
  // component gets it back as a prop (K12). The theme editor view that used to share
  // this header was removed (appearance-questions AQ-1, 2026-10-01).
  const [showInfo, setShowInfo] = useState(false);
  useScreenOpen('settings/appearance/about', () => setShowInfo(true));

  const { canvas, panel, inset, accent } = activeTheme.tokens;

  return (
    <>
      <div data-guide-anchor="appearance">
      <SettingRow
        icon={
          <div className="flex rounded-sm overflow-hidden w-full h-full">
            <div style={{ flex: 1, background: canvas }} />
            <div style={{ flex: 1, background: panel }} />
            <div style={{ flex: 1, background: inset }} />
            <div style={{ flex: 1, background: accent }} />
          </div>
        }
        title="Appearance"
        description={activeTheme.name}
        onClick={() => setOpen(true)}
        // data-guide-anchor (wrapper): the tour's "make it yours" stop presses
        // this row so the theme grid it rings is really open.
      />
      </div>

      {/* D1: one header for all three of ThemeScreen's views. */}
      <Dialog screen="settings/appearance"
        open={open}
        onClose={() => setOpen(false)}
        title={
          showInfo ? 'About Appearance'
            : 'Appearance' // holds Look + Effects too since 2026-09-24, not only themes
        }
        onBack={showInfo ? () => setShowInfo(false) : undefined}
        headerActions={!showInfo ? <InfoIconButton onClick={() => setShowInfo(true)} /> : undefined}
        aria-label="Appearance"
        // A panel, not a document. Its theme cards are a 6px gradient strip and
        // a truncated name -- there is no canvas to size for, so the grid sets
        // no meaningful width floor. At panel width the 2-up cards are 194px,
        // which is ample for a strip plus a label and two 20px icons. Sizing it
        // as a document made it 600px wide for content that needed none of it.
        size="panel"
        fill
      >
        {showInfo && <ScreenMark name="settings/appearance/about" />}
        <ThemeScreen
          onClose={() => setOpen(false)}
          onSendInput={onSendInput}
          onRunCommand={onRunCommand}
          onOpenMarketplace={onOpenMarketplace}
          onPublishTheme={(slug) => { setOpen(false); onPublishTheme?.(slug); }}
          showInfo={showInfo}
        />
      </Dialog>
    </>
  );
}
