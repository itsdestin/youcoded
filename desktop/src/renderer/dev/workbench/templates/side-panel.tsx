/**
 * @name Side panel
 * @kind surface template
 * @job Something you keep open beside the chat. It opens from a button at the right of the top bar.
 * @picture template/side-panel, template/side-panel-button
 * @instead A popup over the chat. Popups open only from Settings or a status bar chip
 * @surfaces chat/games, chat/files
 * @dont dont/side-panel-and-full-screen
 * @question On a phone, is a screen’s name in the center? (question/phone-title-left, question/phone-title-centered)
 */
import { useCallback, useRef, useState } from 'react';
import { Button, CARD_LEVEL_1, CloseButton, SectionLabel, SettingRow } from '../../../components/ui';
import '../../../components/ui/Dialog.css';
import { PhonePlaceTop, usePhonePlaces } from '../../../components/header/phone-place-nav';
import { useEscClose } from '../../../hooks/use-esc-close';
import { useScrollFade } from '../../../hooks/useScrollFade';

export function RemindersPanel({ onAdd, onOpen, onClose }: { onAdd: () => void; onOpen: (title: string) => void; onClose: () => void }) {
  const phone = usePhonePlaces();
  const panelRef = useRef<HTMLDivElement>(null);
  // Escape and Android Back close it. Beside the chat it takes one Escape while you type there, so the
  // next one still stops the assistant; on a phone it is a full screen.
  const focusInside = useCallback(() => !!panelRef.current?.contains(document.activeElement), []);
  useEscClose(true, onClose, phone ? undefined : { layeredWhile: focusInside });
  const scrollRef = useScrollFade<HTMLDivElement>();
  const [today] = useState([['Call the dentist', 'Before noon'], ['Send Maya the notes', 'After the meeting']]);
  const [later] = useState([['Renew the passport', 'Friday'], ['Water the plants', 'Saturday'], ['Book the train', 'Next week']]);
  const group = (label: string, rows: string[][]) => (
    <section>
      <SectionLabel className="mb-2">{label}</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        {rows.map(([title, when]) => <SettingRow key={title} variant="item" title={title} description={when} onClick={() => onOpen(title)} />)}
      </div>
    </section>
  );
  return (
    <div ref={panelRef} className="flex-1 min-h-0 flex flex-col">
      {phone ? <PhonePlaceTop title="Reminders" onClose={onClose} /> : (
        <div className="dialog-header flex items-center gap-1 px-3 py-2 shrink-0">
          <span className="flex-1 min-w-0 truncate text-base font-semibold text-fg">Reminders</span>
          <CloseButton label="Close reminders" onClick={onClose} />
        </div>
      )}
      <div ref={scrollRef} className="scroll-mask flex-1 min-h-0 overflow-y-auto scrollbar-none p-3 space-y-4">
        {group('Today', today)}
        {group('Later', later)}
      </div>
      <div className="shrink-0 px-3 pb-3 max-sm:pb-1"><Button className="w-full" onClick={onAdd}>Add a reminder</Button></div>
    </div>
  );
}
