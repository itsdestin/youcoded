import { useCallback, useEffect, useState } from 'react';
import { ThemeProvider } from '../../state/theme-context';
import { ScreenshotIcon, SizeIcon, OpenIcon, HideIcon } from './BuddyActions';
import { Button } from '../ui/Button';
import { Tooltip } from '../ui/Tooltip';

/**
 * The action-bar window beside the mascot (under the chat in taskbar style): screenshot, chat
 * size, open the app, hide. The window is larger than the row, for tooltips and the press
 * bounce (shared/buddy-geometry.ts). It stays shown; visibility is CSS from buddy:bar-state.
 */
function BarButton({ label, onClick, busy, hint, children }: {
  label: string;
  hint: 'top' | 'bottom';
  onClick: () => void;
  busy?: boolean;
  children: React.ReactNode; // the icon
}) {
  return (
    <Tooltip text={label} placement={hint}>
      <Button
        variant="ghost"
        size="icon"
        aria-label={label}
        onClick={onClick}
        disabled={busy}
        className="buddy-bar-btn"
        // The press bounce is in buddy.css.
        data-busy={busy ? '1' : '0'}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

/** No positioning (the workbench draws them too). `hint`: tooltip side. */
export function BuddyBarButtons({ hint = 'top' }: { hint?: 'top' | 'bottom' } = {}) {
  const [capturing, setCapturing] = useState(false);
  const [large, setLarge] = useState(false);
  useEffect(() => window.claude?.buddy?.onChatSize?.((s) => setLarge(s === 'large')), []);

  const onCapture = useCallback(async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      await window.claude?.buddy?.captureDesktop?.();
    } finally {
      // Hold the press so the click is seen.
      setTimeout(() => setCapturing(false), 150);
    }
  }, [capturing]);

  // Hints must fit inside this small window.
  return (
    <div className="layer-surface flex items-center gap-0.5 p-1">
      <BarButton hint={hint} label="Screenshot desktop" onClick={onCapture} busy={capturing}><ScreenshotIcon /></BarButton>
      <BarButton hint={hint} label={large ? 'Smaller chat' : 'Bigger chat'} onClick={() => { void window.claude?.buddy?.toggleChatSize?.(); }}><SizeIcon /></BarButton>
      <BarButton hint={hint} label="Open YouCoded" onClick={() => { void window.claude?.buddy?.openMain?.(); }}><OpenIcon /></BarButton>
      <BarButton hint={hint} label="Hide buddy" onClick={() => { void window.claude?.buddy?.dismiss?.(); }}><HideIcon /></BarButton>
    </div>
  );
}

export function BuddyBarApp() {
  const [visible, setVisible] = useState(true);
  const [under, setUnder] = useState(false);

  useEffect(() => {
    document.body.setAttribute('data-mode', 'buddy-bar');
  }, []);

  useEffect(() => {
    const off = window.claude?.buddy?.onBarState?.((s: { visible: boolean; under?: boolean }) => { setVisible(!!s.visible); setUnder(!!s.under); });
    return off;
  }, []);

  return (
    <ThemeProvider>
      <div className="buddy-bar-root" data-visible={visible ? '1' : '0'} data-under={under ? '1' : '0'}>
        <BuddyBarButtons hint={under ? 'bottom' : 'top'} />
      </div>
    </ThemeProvider>
  );
}
