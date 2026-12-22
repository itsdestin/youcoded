// Designs for choosing the computer's files over remote access (`shoot dev/picker#<design>`), waiting for the
// owner's pick. Practice data only; the chosen one becomes a real component and this file goes.
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, CARD_LEVEL_1, Dialog, MenuItem, SearchFilterPill, SectionLabel, SegmentedTabs } from '../../../components/ui';
import { FileKindIcon, FolderIcon, ImageIcon } from '../../../components/project-view/icons';
import { ScreenMark, useScreenOpen } from '../../../shoot-mode';

type Row = { name: string; kind: 'folder' | 'image' | 'pdf' | 'text' | 'sheet'; meta: string };

const RECENT: Row[] = [
  { name: 'works_town_mid.png', kind: 'image', meta: 'Pictures · 4 min ago' },
  { name: 'Lease renewal.pdf', kind: 'pdf', meta: 'Downloads · 1 hour ago' },
  { name: 'budget-2027.xlsx', kind: 'sheet', meta: 'Documents · Yesterday' },
  { name: 'trip notes.md', kind: 'text', meta: 'Documents · Yesterday' },
];
const PLACES: Row[] = [
  { name: 'Home', kind: 'folder', meta: '/home/sam' },
  { name: 'Desktop', kind: 'folder', meta: '6 items' },
  { name: 'Documents', kind: 'folder', meta: '48 items' },
  { name: 'Downloads', kind: 'folder', meta: '112 items' },
  { name: 'Pictures', kind: 'folder', meta: '86 items' },
];
const PICTURES: Row[] = [
  { name: 'Screenshots', kind: 'folder', meta: '41 items' },
  { name: 'Town maps', kind: 'folder', meta: '12 items' },
  { name: 'works_town_mid.png', kind: 'image', meta: '1.8 MB · 4 min ago' },
  { name: 'works_town_small.png', kind: 'image', meta: '420 KB · 6 min ago' },
  { name: 'garden plan.jpg', kind: 'image', meta: '2.1 MB · 3 Dec' },
  { name: 'receipt-oct.pdf', kind: 'pdf', meta: '96 KB · 28 Oct' },
  { name: 'front door.jpg', kind: 'image', meta: '3.4 MB · 19 Oct' },
];
const FOLDERS: Row[] = [
  { name: 'Recipes', kind: 'folder', meta: '23 items' },
  { name: 'School', kind: 'folder', meta: '61 items' },
  { name: 'Taxes', kind: 'folder', meta: '9 items' },
  { name: 'Travel', kind: 'folder', meta: '17 items' },
  { name: 'Website', kind: 'folder', meta: '34 items' },
];

function Rows({ rows, picked }: { rows: Row[]; picked?: string }) {
  return (
    <div className={`${CARD_LEVEL_1} p-1.5 flex flex-col gap-0.5`}>
      {rows.map((r) => (
        <button key={r.name} type="button" aria-pressed={picked === r.name || undefined}
          className={`w-full min-h-11 px-2 py-1.5 rounded-md flex items-center gap-3 text-left transition-colors ${picked === r.name ? 'bg-accent text-on-accent' : 'hover:bg-inset'}`}>
          <span className={`shrink-0 ${picked === r.name ? '' : 'text-fg-muted'}`}>{r.kind === 'folder' ? <FolderIcon size={18} /> : <FileKindIcon kind={r.kind} size={18} />}</span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm truncate">{r.name}</span>
            <span className={`block text-2xs truncate ${picked === r.name ? 'opacity-80' : 'text-fg-muted'}`}>{r.meta}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** A stand-in photo, so the grid shows what real thumbnails would do. */
const photo = (i: number) => {
  const [sky, hill, sun] = [['#8ec5e8', '#4f7f52', '#fff3b0'], ['#f3b38a', '#7a4b63', '#ffe1a8'], ['#b9d7c4', '#3f6b6b', '#ffffff'], ['#a7a3d8', '#40406e', '#f7d6e6']][i % 4];
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect width="120" height="80" fill="${sky}"/><circle cx="${30 + i * 13}" cy="24" r="9" fill="${sun}"/><path d="M0 60 Q30 ${34 + i * 3} 60 56 T120 48 V80 H0Z" fill="${hill}"/></svg>`)}`;
};

function Tiles({ rows, picked }: { rows: Row[]; picked?: string }) {
  return (
    <div className="grid grid-cols-3 gap-2">
      {rows.map((r, i) => (
        <button key={r.name} type="button" className={`${CARD_LEVEL_1} p-1.5 text-left ${picked === r.name ? 'ring-2 ring-accent' : ''}`}>
          <span className="h-20 rounded-md bg-inset flex items-center justify-center text-fg-muted">
            {r.kind === 'folder' ? <FolderIcon size={30} /> : r.kind === 'image' ? <img src={photo(i)} alt="" className="w-full h-full object-cover rounded-md" /> : <FileKindIcon kind={r.kind} size={30} />}
          </span>
          <span className="block mt-1.5 text-2xs text-fg truncate">{r.name}</span>
        </button>
      ))}
    </div>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return <section className="space-y-2"><SectionLabel>{label}</SectionLabel>{children}</section>;
}

const Search = ({ where }: { where: string }) => (
  <SearchFilterPill value="" onChange={() => {}} placeholder={`Search ${where}`} inputAriaLabel={`Search ${where}`} />
);
const Pair = ({ main }: { main: string }) => (
  <div className="flex max-sm:flex-col-reverse sm:justify-end gap-2">
    <Button variant="secondary" className="max-sm:w-full">Cancel</Button>
    <Button className="max-sm:w-full">{main}</Button>
  </div>
);

export default function PickerDesigns() {
  const [design, setDesign] = useState<string | null>(null);
  useScreenOpen('dev/picker', () => setDesign(new URLSearchParams(location.search).get('picker')));
  if (!design) return null;
  const close = () => setDesign(null);
  const from = (
    <SegmentedTabs variant="contained" tall value="computer" onChange={() => {}} aria-label="Where the file is"
      tabs={[{ id: 'device', label: 'This device' }, { id: 'computer', label: 'Your computer' }]} />
  );
  switch (design) {
    case 'start-menu': return createPortal(
      // Sits where the real one would: over the paperclip.
      <div role="menu" aria-label="Attach from" className="layer-surface fixed left-3 bottom-32 w-56 rounded-md p-1.5 text-sm" style={{ zIndex: 62 }}>
        <ScreenMark name="dev/picker" />
        <MenuItem onSelect={close}><span className="flex items-center gap-2 min-h-8"><ImageIcon size={16} />This device</span></MenuItem>
        <MenuItem onSelect={close}><span className="flex items-center gap-2 min-h-8"><FolderIcon size={16} />Your computer</span></MenuItem>
      </div>, document.body);
    case 'start-tabs': return (
      <Dialog open onClose={close} title="Attach files" size="document" screen="dev/picker" footer={<Pair main="Attach 1 file" />}>
        {from}<Search where="your computer" /><Group label="Recent"><Rows rows={RECENT} picked="works_town_mid.png" /></Group><Group label="Places"><Rows rows={PLACES} /></Group>
      </Dialog>);
    case 'browse-recent': return (
      <Dialog open onClose={close} title="Your computer" size="document" screen="dev/picker" footer={<Pair main="Attach 1 file" />}>
        <Search where="your computer" /><Group label="Recent"><Rows rows={RECENT} picked="works_town_mid.png" /></Group><Group label="Places"><Rows rows={PLACES} /></Group>
      </Dialog>);
    case 'browse-list': return (
      <Dialog open onClose={close} onBack={() => {}} title="Pictures" subtitle="Home › Pictures" size="document" screen="dev/picker" footer={<Pair main="Attach 1 file" />}>
        <Search where="Pictures" /><Rows rows={PICTURES} picked="works_town_mid.png" />
      </Dialog>);
    case 'browse-tiles': return (
      <Dialog open onClose={close} onBack={() => {}} title="Pictures" subtitle="Home › Pictures" size="document" screen="dev/picker" footer={<Pair main="Attach 1 file" />}>
        <Search where="Pictures" /><Tiles rows={PICTURES} picked="works_town_mid.png" />
      </Dialog>);
    case 'folder': return (
      <Dialog open onClose={close} onBack={() => {}} title="Choose a folder" subtitle="Your computer: Home › Documents" size="document" screen="dev/picker" footer={<Pair main="Use “Documents”" />}>
        <Rows rows={FOLDERS} />
      </Dialog>);
    default: return null;
  }
}
