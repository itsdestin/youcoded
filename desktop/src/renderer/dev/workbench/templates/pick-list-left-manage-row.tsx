/**
 * @name Pick list with its manage row at the left
 * @kind surface template
 * @job The second look the app uses for the last row of a pick list: at the left with an icon and no line above.
 * @picture template/pick-list-left-manage-row
 * @instead Mixing both looks for the same list
 * @surfaces chat/model-picker
 * @dont dont/menus-and-lists
 * @question Destin has not picked between this and the centered last row in template/quick-picker.
 */
import { useState } from 'react';
import { CogIcon } from '../../../components/project-view/icons';

export function VoiceList({ onManage }: { onManage: () => void }) {
  const [picked, setPicked] = useState('Amber');
  return (
    <div role="listbox" aria-label="Voice" className="layer-surface w-72 max-w-full p-2 flex flex-col">
      {['Amber', 'Juniper', 'Slate', 'Willow'].map((name) => (
        <button key={name} type="button" role="option" aria-selected={name === picked} onClick={() => setPicked(name)}
          className={`w-full text-left text-xs rounded-md px-2 py-2 transition-colors ${name === picked ? 'bg-inset text-fg' : 'text-fg-2 hover:bg-inset hover:text-fg'}`}>
          {name}
        </button>
      ))}
      <button type="button" onClick={onManage}
        className="w-full text-left text-xs rounded-md px-2 py-2 flex items-center gap-2 text-fg-muted hover:bg-inset hover:text-fg transition-colors">
        <CogIcon size={13} />
        Manage voices…
      </button>
    </div>
  );
}
