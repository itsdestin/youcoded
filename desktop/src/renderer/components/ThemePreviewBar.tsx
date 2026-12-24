// "Previewing: Keep / Undo" while a theme being built is on screen.
import { createPortal } from 'react-dom';
import { useTheme } from '../state/theme-context';

// WHY fixed colours and font, set inline: the previewed theme is exactly what may be unreadable, so
// nothing here may come from it.
const BOX = { position: 'fixed', left: '50%', transform: 'translateX(-50%)', top: 'calc(env(safe-area-inset-top, 0px) + 8px)',
  zIndex: 2147483647, display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px 6px 14px', borderRadius: 999,
  background: '#111111', color: '#ffffff', border: '1px solid #ffffff', boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
  fontFamily: 'system-ui, sans-serif', fontSize: 13, whiteSpace: 'nowrap', pointerEvents: 'auto', WebkitAppRegion: 'no-drag' } as const;
const BUTTON = { font: 'inherit', fontWeight: 600, padding: '4px 12px', borderRadius: 999, cursor: 'pointer',
  border: '1px solid #ffffff', background: '#111111', color: '#ffffff' } as const;

export function ThemePreviewBar() {
  const { previewing, keepPreview, undoPreview } = useTheme();
  if (!previewing) return null;
  return createPortal(
    <div role="status" style={BOX as React.CSSProperties}>
      <span>Previewing</span>
      <button type="button" style={{ ...BUTTON, background: '#ffffff', color: '#111111' }} onClick={keepPreview}>Keep</button>
      <button type="button" style={BUTTON} onClick={undoPreview}>Undo</button>
    </div>,
    document.body,
  );
}
