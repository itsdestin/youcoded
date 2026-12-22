// Narrow-viewport chat/terminal toggle: one button showing the view you'd switch
// TO. Sized like ArtifactDrawerButton. Its own file so that rule is testable.

import { ChatIcon, TerminalIcon } from './Icons';
import { Tooltip } from './ui';
import { ON_INSET_CONTROL } from './header/control-states';

export type ViewMode = 'chat' | 'terminal';

interface Props {
  viewMode: ViewMode;
  onToggleView: (v: ViewMode) => void;
}

export default function NarrowViewToggle({ viewMode, onToggleView }: Props) {
  const nextView: ViewMode = viewMode === 'chat' ? 'terminal' : 'chat';
  const label = nextView === 'terminal' ? 'Switch to terminal' : 'Switch to chat';

  return (
    // data-view-toggle: ViewToggleHint's coach mark points here.
    <div data-view-toggle className="bg-inset rounded-md p-0.5 shrink-0">
      <Tooltip text={label} placement="bottom">
      <button
        onClick={() => onToggleView(nextView)}
        className={`coarse-hit px-2 py-1 rounded-[var(--radius-toggle)] flex items-center ${ON_INSET_CONTROL}`}
        aria-label={label}
      >
        {nextView === 'terminal'
          ? <TerminalIcon className="w-4 h-4" />
          : <ChatIcon className="w-4 h-4" />}
      </button>
      </Tooltip>
    </div>
  );
}
