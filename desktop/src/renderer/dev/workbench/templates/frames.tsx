// What the photographed templates stand in: a page to lay them on, a popup's surface, and a chat with
// its top bar. Never copied; the templates beside this file are what a design copies.
import { useRef, useState, type ReactNode } from 'react';
import { CaptionButtons, MacTrafficLights, ProjectsButton, SettingsGearButton } from '../../../components/HeaderBar';
import { PagesButton } from '../../../components/pages/PagesButton';
import { PhonePlaceFoot, usePhonePlaces } from '../../../components/header/phone-place-nav';
import { ON_INSET_CONTROL } from '../../../components/header/control-states';
import { useEscClose } from '../../../hooks/use-esc-close';
import { ScreenMark } from '../../../shoot-mode';

export function Sheet({ screen, onClose, children }: { screen: string; onClose: () => void; children: ReactNode }) {
  useEscClose(true, onClose);
  return (
    <div role="dialog" aria-label={screen} data-template-scene className="[--template-scene:1] fixed inset-0 z-40 overflow-auto bg-canvas text-fg p-3 sm:p-8">
      <ScreenMark name={screen} />
      <div className="flex flex-wrap items-start justify-center gap-4 sm:gap-8">{children}</div>
    </div>
  );
}

/** The surface and padding of a popup, with no title. */
export function PopupSurface({ wide = false, children }: { wide?: boolean; children: ReactNode }) {
  return <div className="layer-surface w-full p-4 space-y-4" style={{ maxWidth: wide ? 600 : 420 }}>{children}</div>;
}

const icon = (path: ReactNode) => (
  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{path}</svg>
);
const BELL = icon(<><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a2 2 0 0 0 3.4 0" /></>);

const MENU = icon(<path d="M4 6h16M4 12h16M4 18h16" />);

/** A conversation under the real top bar. `panel` sits beside it with the reminders button lit (a phone shows only the
 *  panel); `chip` sits under the message box. */
export function ChatFrame({ screen, panel, reminders = !!panel, onReminders, chip }: { screen?: string; panel?: ReactNode; reminders?: boolean; onReminders?: () => void; chip?: ReactNode }) {
  const headerRef = useRef<HTMLDivElement>(null);
  const phone = usePhonePlaces();
  return (
    <div role={screen ? 'dialog' : undefined} aria-label={screen} data-template-scene className="[--template-scene:1] screen-view fixed inset-0 z-40 bg-panel text-fg flex flex-col">
      {screen && <ScreenMark name={screen} />}
      {phone && panel ? <>{panel}<PhonePlaceFoot current={null} /></> : <>
        <div ref={headerRef} className="header-bar !relative flex items-center justify-between h-10 px-2 sm:px-3 shrink-0 select-none">
          <MacTrafficLights headerRef={headerRef} />
          {phone ? (
            <div className="flex items-center gap-2 min-w-0 px-1 text-sm">{MENU}<span className="truncate">Meeting notes</span></div>
          ) : (
            <div className="flex items-center gap-1 sm:gap-2">
              <SettingsGearButton settingsOpen={false} onToggleSettings={() => {}} />
              <PagesButton />
              <ProjectsButton />
            </div>
          )}
          <div className="flex items-center gap-1 sm:gap-2">
            {(reminders || onReminders) && (
              <div className="flex bg-inset rounded-md p-0.5">
                <button type="button" aria-label="Reminders" aria-pressed={reminders} onClick={onReminders}
                  className={`px-2 py-1 rounded-[var(--radius-toggle)] flex items-center ${ON_INSET_CONTROL} ${reminders ? '!bg-accent !text-on-accent' : ''}`}>{BELL}</button>
              </div>
            )}
            {!phone && <CaptionButtons />}
          </div>
        </div>
        <div className="screen-body flex-1 min-h-0 flex">
          <main className="screen-pane screen-pane--frame flex-1 min-w-0 flex flex-col justify-end gap-3 p-4 overflow-hidden rounded-xl bg-canvas text-sm">
            <Said>Can you turn my notes from Tuesday into a short list?</Said>
            <Replied>Here it is: book the room for May, ask Theo for the budget, and send Maya the final dates.</Replied>
            <Said>Remind me to send Maya the notes after the meeting.</Said>
            <Replied>Done. It is on today’s list.</Replied>
          </main>
          {panel && <aside className="screen-pane screen-pane--panel w-[380px] shrink-0 flex flex-col overflow-hidden rounded-xl bg-panel">{panel}</aside>}
        </div>
        <div className="shrink-0 pb-2 space-y-1.5" style={{ paddingInline: phone ? 'var(--frame-edge, 10px)' : '0.75rem' }}>
          <div className="rounded-2xl bg-inset px-4 py-3 text-sm text-fg-muted">Message your assistant…</div>
          <div className="flex items-center gap-2 h-5 sm:px-1 text-3xs text-fg-muted">{chip}</div>
        </div>
      </>}
    </div>
  );
}

const Said = ({ children }: { children: ReactNode }) => <div className="self-end max-w-[80%] rounded-2xl rounded-br-sm bg-accent text-on-accent px-5 py-3">{children}</div>;
const Replied = ({ children }: { children: ReactNode }) => <div className="self-start max-w-[80%] rounded-2xl rounded-bl-sm bg-inset px-5 py-3">{children}</div>;

/** A popup over that conversation. Closing it leaves the conversation. */
export function OverChat({ popup }: { popup: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(true);
  return <><ChatFrame />{open && popup(() => setOpen(false))}</>;
}
