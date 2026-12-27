/**
 * @name Full screen
 * @kind surface template
 * @job Something too big to sit beside the chat. It opens from a button at the left of the top bar.
 * @picture template/full-screen
 * @instead A popup over the chat, a second title inside the screen, or a filled Back button
 * @surfaces library, projects
 * @dont dont/side-panel-and-full-screen
 * @approved yes
 */
import type { ReactNode } from 'react';
import { ScreenBand } from '../../../components/ScreenBand';
import { usePhonePlaces } from '../../../components/header/phone-place-nav';
import { useEscClose } from '../../../hooks/use-esc-close';

/** `side`: a list at the left. On a phone the list and what you picked take turns, so the list shows alone. */
export function FullScreen({ active, title, icon, onBack, onSettings, side, children }: { active: 'pages' | 'projects' | null; title: string; icon: ReactNode; onBack: () => void; onSettings: () => void; side?: ReactNode; children: ReactNode }) {
  const phone = usePhonePlaces();
  useEscClose(true, onBack);
  return (
    <div className={`screen-view fixed inset-0 bg-panel z-40 flex flex-col${phone ? ' phone-page' : ''}`}>
      <ScreenBand settingsOpen={false} onToggleSettings={onSettings} active={active} icon={icon} title={title} onBack={onBack} />
      <div className="screen-body flex-1 min-h-0 flex">
        {side && (
          <aside className={`screen-pane screen-pane--panel ${phone ? 'flex-1' : 'w-60 shrink-0'} flex flex-col overflow-hidden rounded-xl bg-canvas`}>
            <div className="scroll-mask flex-1 min-h-0 overflow-y-auto p-2">{side}</div>
          </aside>
        )}
        {!(side && phone) && (
          <main className="screen-pane screen-pane--frame flex-1 min-w-0 flex flex-col overflow-hidden rounded-xl bg-canvas">
            <div className="scroll-mask flex-1 min-h-0 overflow-y-auto flex flex-col">{children}</div>
          </main>
        )}
      </div>
    </div>
  );
}
