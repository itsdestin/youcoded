// An entry to the chat importer: the caller draws the control, this holds the popup. Computer only, so
// callers check `openInOs` first.
import { useState, type ReactNode } from 'react';
import ImportChatsModal from './ImportChatsModal';
import { showProject } from '../state/show-project';

export default function ImportChatsButton({ children }: { children: (open: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {children(() => setOpen(true))}
      {open && <ImportChatsModal onClose={() => setOpen(false)} onDone={(folder) => { setOpen(false); showProject(folder); }} />}
    </>
  );
}
