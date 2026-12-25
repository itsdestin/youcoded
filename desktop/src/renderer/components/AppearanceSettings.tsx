// Settings → Appearance: the row and the popup that holds ThemeScreen.
import { useState, useCallback } from 'react';
import ThemeScreen from './ThemeScreen';
import { useTextSize } from './appearance/TextSizeRow';
import { InfoIconButton } from './SettingsExplainer';
import { useTheme } from '../state/theme-context';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { useGuideReset } from './guide/guide-events';
import { Dialog, SettingRow } from './ui';

/** Compact "Appearance" row — opens ThemeScreen in a centered popup modal */
export default function ThemeButton({ onSendInput, onRunCommand, onOpenMarketplace, onPublishTheme }: { onSendInput?: (text: string) => void; onRunCommand?: (command: string) => void; onOpenMarketplace?: () => void; onPublishTheme?: (slug: string) => void }) {
  const { activeTheme } = useTheme();
  const textSize = useTextSize();
  const [open, setOpen] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  useScreenOpen('settings/appearance', () => setOpen(true));
  // The first-run tour moving on closes this dialog (guide-events.ts).
  // Every way out drops the About view, so reopening starts on the main page.
  const close = useCallback(() => { setOpen(false); setShowInfo(false); }, []);
  useGuideReset(close);
  // ThemeScreen fills this Dialog but cannot reach its header, so the view flags live here and drive title and
  // onBack.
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
        // The only place outside the popup that says where text size lives. First, so a long theme name
        // is what gets cut off.
        description={textSize === null ? activeTheme.name : `Text size ${textSize}% · ${activeTheme.name}`}
        onClick={() => setOpen(true)}
      // data-guide-anchor (wrapper): the tour's "make it yours" stop presses
      // this row so the theme grid it rings is really open.
      />
      </div>

      {/* D1: one header for all three of ThemeScreen's views. */}
      <Dialog screen="settings/appearance"
        open={open}
        onClose={close}
        title={
          showInfo ? 'About Appearance'
            : 'Appearance' // holds Look + Effects too, not only themes
        }
        onBack={showInfo ? () => setShowInfo(false) : undefined}
        headerActions={!showInfo ? <InfoIconButton onClick={() => setShowInfo(true)} /> : undefined}
        aria-label="Appearance"
        // A panel, not a document: the theme cards are small strips that need no minimum width.
        size="panel"
        fill
      >
        {showInfo && <ScreenMark name="settings/appearance/about" />}
        <ThemeScreen
          onClose={close}
          onSendInput={onSendInput}
          onRunCommand={onRunCommand}
          onOpenMarketplace={onOpenMarketplace}
          onPublishTheme={onPublishTheme}
          showInfo={showInfo}
        />
      </Dialog>
    </>
  );
}
