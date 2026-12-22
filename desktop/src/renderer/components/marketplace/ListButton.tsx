// "Add to list": put a listing, or one part of it, into lists of your own. Nothing is installed.
import { useState } from 'react';
import { Button, Checkbox, Dialog, TextInput } from '../ui';
import { setList, useLists } from '../../state/lists-store';

export default function ListButton({ itemKey }: { itemKey: string }) {
  const lists = useLists();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  if (!lists) return null;

  const create = () => {
    const clean = name.trim();
    if (!clean) return;
    // hasOwn: a list called "constructor" is a name, not the object's own machinery.
    void setList(clean, [...(Object.hasOwn(lists, clean) ? lists[clean] : []), itemKey]);
    setName('');
  };

  return (
    <>
      <Button variant="ghost" size="icon" aria-label="Add to list" title="Add to list" onClick={() => setOpen(true)}>
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h12M4 12h8M4 18h8M18 13v8M14 17h8" />
        </svg>
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Add to list" size="prompt"
        noScreen="A small picker over the detail page; marketplace-lists.test.tsx covers it">
        <div className="flex flex-col gap-2">
          {Object.entries(lists).map(([list, ids]) => (
            <label key={list} className="flex items-center gap-2 text-sm text-fg">
              <Checkbox checked={ids.includes(itemKey)} aria-label={list}
                onChange={(on) => { void setList(list, on ? [...ids, itemKey] : ids.filter((i) => i !== itemKey)); }} />
              <span className="truncate">{list}</span>
            </label>
          ))}
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); create(); }}>
            <TextInput size="sm" value={name} maxLength={40} placeholder="New list" aria-label="New list name"
              onChange={(e) => setName(e.target.value)} className="min-w-0 flex-1" />
            <Button variant="secondary" size="sm" type="submit" disabled={!name.trim()}>Create</Button>
          </form>
        </div>
      </Dialog>
    </>
  );
}
