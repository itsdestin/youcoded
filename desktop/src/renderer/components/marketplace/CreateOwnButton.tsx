// "Create your own": a separate copy under your own name, to change as you like.
import { useState } from 'react';
import { Button, Dialog, FieldError, TextInput } from '../ui';
import { useMarketplace } from '../../state/marketplace-context';
import { announce } from '../../utils/announce';
import { plainMessage } from '../../utils/ipc-error';

export default function CreateOwnButton({ id, name, disabled }: { id: string; name: string; disabled?: boolean }) {
  const mp = useMarketplace();
  const [open, setOpen] = useState(false);
  const [own, setOwn] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!window.claude?.skills?.createOwn) return null;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.claude.skills.createOwn(id, own);
      if (!result?.ok) { setError(result?.error || 'It could not be created. No reason was reported.'); return; }
      setOpen(false);
      announce(`Created ${own.trim()}. It is in Your library; ask your assistant to change it.`);
      await mp.refresh();
    } catch (e) {
      setError(plainMessage(e, 'It could not be created.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="secondary" size="lg" disabled={disabled} onClick={() => { setOwn(`My ${name}`.slice(0, 60)); setError(null); setOpen(true); }}>Create your own</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Create your own" size="prompt"
        noScreen="A one-field prompt over the detail page; marketplace-create-own.test.tsx covers it">
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <p className="text-sm text-fg-2">A separate copy of {name} that you can change. Anything it runs on its own will run twice while both are installed.</p>
          <TextInput autoFocus value={own} maxLength={60} aria-label="Name" onChange={(e) => setOwn(e.target.value)} />
          {error && <FieldError>{error}</FieldError>}
          <div className="flex justify-end">
            <Button variant="primary" size="lg" type="submit" disabled={busy || !own.trim()}>{busy ? 'Creating…' : 'Create'}</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
