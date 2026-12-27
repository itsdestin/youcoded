// @vitest-environment jsdom
// The behaviour a new design copies from the templates (dev/workbench/templates/).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EscCloseProvider, useDismissTop } from '../src/renderer/hooks/use-esc-close';
import { VoiceGrid } from '../src/renderer/dev/workbench/templates/card-grid';
import { RemindersPanel } from '../src/renderer/dev/workbench/templates/side-panel';
import { NewBackupPopup } from '../src/renderer/dev/workbench/templates/multi-group-popup';
import { Button, Callout, Chip, Dialog, Menu, MenuItem, Pill, PillButton, Select, Toggle } from '../src/renderer/components/ui';
import { TagChip } from '../src/renderer/components/tags/TagChip';
import { EmptyNotesList, NotesScreenError } from '../src/renderer/dev/workbench/templates/empty-loading-error';
import { ProfileForm } from '../src/renderer/dev/workbench/templates/form-controls';
import { NotebookField, NotebookPicker } from '../src/renderer/dev/workbench/templates/menus-and-lists';

afterEach(cleanup);
const noop = () => {};

describe('card grid', () => {
  const voice = { id: 'amber', name: 'Amber', author: '@maya', language: 'English', installs: 1, size: '82 MB', description: 'Calm.' };
  it('Enter opens the card, and Enter on its star does not', () => {
    const onOpen = vi.fn();
    render(<VoiceGrid title="Voices" voices={[voice]} onOpen={onOpen} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Add Amber to favorites' }), { key: 'Enter' });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('heading', { name: 'Amber' }).closest('[role="button"]')!, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith('amber');
  });
});

describe('side panel', () => {
  const Back = () => { const back = useDismissTop(); return <button onClick={back}>phone back</button>; };
  const open = (onClose: () => void) => render(<EscCloseProvider><textarea aria-label="chat" /><Back /><RemindersPanel onAdd={noop} onOpen={noop} onClose={onClose} /></EscCloseProvider>);

  it('closes on Escape and on Android Back', () => {
    const onClose = vi.fn();
    open(onClose);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('phone back'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('takes one Escape while the keyboard is in the chat, so the next stops the assistant', () => {
    const onClose = vi.fn();
    open(onClose);
    screen.getByLabelText('chat').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('several groups: nothing is created without a name', () => {
  const onCreate = vi.fn();
  render(<EscCloseProvider><NewBackupPopup onCreate={onCreate} onClose={noop} /></EscCloseProvider>);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  ' } });
  expect(screen.getByRole('button', { name: 'Create backup' })).toBeDisabled();
  fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter' });
  expect(onCreate).not.toHaveBeenCalled();
});

it('jump popup with five: no search box, and the arrow keys keep the lit row in view', () => {
  const into = vi.fn();
  Element.prototype.scrollIntoView = into;
  const notebooks = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: `Notebook ${id}`, description: '', notes: 1 }));
  const onPick = vi.fn();
  render(<EscCloseProvider><NotebookPicker notebooks={notebooks} currentId="a" onPick={onPick} onRemove={noop} onAdd={noop} onClose={noop} /></EscCloseProvider>);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(into.mock.contexts[0]).toHaveTextContent('Notebook b');
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith('b');
});

it('jump popup with six: the search box has focus, stays when nothing matches, and Enter picks the match', () => {
  const notebooks = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, name: `Notebook ${id}`, description: '', notes: 1 }));
  const onPick = vi.fn();
  render(<EscCloseProvider><NotebookPicker notebooks={notebooks} currentId="a" onPick={onPick} onRemove={noop} onAdd={noop} onClose={noop} /></EscCloseProvider>);
  const box = screen.getByLabelText('Jump to notebook');
  expect(box).toHaveFocus();
  fireEvent.change(box, { target: { value: 'zzz' } });
  expect(screen.getByLabelText('Jump to notebook')).toBe(box);
  fireEvent.change(box, { target: { value: 'book f' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith('f');
});

describe('search list under its field', () => {
  const some = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `n${i}`, name: `Notebook ${i}` }));
  const open = (n: number, onChange = noop as (id: string | null) => void) => {
    render(<EscCloseProvider><NotebookField notebooks={some(n)} value="n1" onChange={onChange} onManage={noop} /></EscCloseProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Notebook' }));
  };

  it('has a search box only above five', () => {
    open(5);
    expect(screen.queryByLabelText('Search notebooks')).toBeNull();
    cleanup();
    open(6);
    fireEvent.change(screen.getByLabelText('Search notebooks'), { target: { value: '4' } });
    expect(screen.getAllByRole('button', { name: /^Notebook \d/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'No notebook' })).toBeNull();
  });

  it('“No notebook” is picked like any other row', () => {
    const onChange = vi.fn();
    open(3, onChange);
    fireEvent.click(screen.getByRole('button', { name: 'No notebook' }));
    expect(onChange).toHaveBeenCalledWith(null);
    expect(screen.queryByRole('button', { name: 'No notebook' })).toBeNull();
  });
});

// decided-looks.css draws decided looks over the shared components in the pictures. A selector that no longer finds
// its component leaves the picture showing the old look, with nothing failing.
describe('the decided looks still find their components', () => {
  const css = readFileSync(resolve(__dirname, '../src/renderer/dev/workbench/templates/decided-looks.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...css.matchAll(/^\s*(\[data-decided-looks\][^{]*)\{/gm)].map((m) => m[1].trim());

  it('every selector matches something the shared components draw', () => {
    render(
      <EscCloseProvider>
        <div data-decided-looks="">
          <Callout actions={<Button>Fix</Button>}>Words</Callout>
          <Callout details="x" actions={<Button>Fix</Button>}>Words</Callout>
          <EmptyNotesList onStart={noop} />
          <Menu open onOpenChange={noop} label="Menu" trigger={<PillButton open onClick={noop}>Online</PillButton>}><MenuItem onSelect={noop}>One</MenuItem></Menu>
          <Pill>Synced</Pill><Chip>9 files</Chip><TagChip tag={{ label: 'home', color: 'tag-green' }} />
          <Toggle checked={false} onChange={noop} aria-label="Sound" />
          <ProfileForm handle="maya" onSaveHandle={noop} />
          <NotesScreenError details="x" onRetry={noop} />
          <Dialog open onClose={noop} title="Popup" noScreen="test">Body</Dialog>
        </div>
        <NotebookField notebooks={['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, name: id }))} value="a" onChange={noop} onManage={noop} />
        <Select aria-label="Pick" value="a" onChange={noop} options={[{ value: 'a', label: 'A' }]} />
      </EscCloseProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Notebook' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
    document.body.setAttribute('data-decided-looks', '');
    expect(selectors.length).toBeGreaterThanOrEqual(20);
    for (const s of selectors) expect(document.querySelector(s), s).not.toBeNull();
    for (const label of [screen.getByText('Synced'), screen.getByRole('button', { name: 'Online' }), screen.getByText('9 files'), screen.getByText('home').closest('.border')!]) {
      expect(label.matches(selectors.find((s) => s.includes('[data-chip]'))!)).toBe(true);
    }
    document.body.removeAttribute('data-decided-looks');
  });
});
