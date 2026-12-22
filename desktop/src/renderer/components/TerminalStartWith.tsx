// The new-chat form's second choice for a terminal: what it starts with.
import { useEffect, useState } from 'react';
import { AnchorTip, Select } from './ui';
import { reportFailure } from '../utils/report-failure';

export function TerminalStartWith({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [programs, setPrograms] = useState<Array<{ id: string; name: string }>>([]);
  // Looked up each time Terminal is picked, so a program installed a minute ago is listed.
  useEffect(() => {
    let live = true;
    window.claude.session.terminalPrograms?.()
      .then((found) => { if (live && Array.isArray(found)) setPrograms(found); })
      // The plain terminal still works without the list.
      .catch((cause: unknown) => reportFailure({ what: 'look for programs to start', cause, where: 'TerminalStartWith', show: 'log-only' }));
    return () => { live = false; };
  }, []);

  return (
    <div>
      <label className="text-xs font-medium text-fg-muted mb-1 flex items-center">
        Start with
        <AnchorTip label="About the terminal" trigger="hover" placement="top" widthClass="w-72" className="ml-1">
          <p>A terminal is a window where you type commands to your computer. It has no chat, and no assistant unless you start one.</p>
          <p>Assistant programs you have installed yourself, such as OpenCode or Codex, are listed here.</p>
        </AnchorTip>
      </label>
      <Select
        size="sm"
        aria-label="Start with"
        onCard
        // One of its hosts is the session menu (z-9000): without this the list opens behind it.
        escapeHost
        value={value}
        onChange={onChange}
        options={[{ value: '', label: 'Plain terminal' }, ...programs.map((p) => ({ value: p.id, label: p.name }))]}
      />
    </div>
  );
}
