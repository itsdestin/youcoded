// @vitest-environment jsdom
// The behaviour a new design copies from the templates (dev/workbench/templates/).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EscCloseProvider, useDismissTop } from '../src/renderer/hooks/use-esc-close';
import { VoiceGrid } from '../src/renderer/dev/workbench/templates/card-grid';
import { RemindersPanel } from '../src/renderer/dev/workbench/templates/side-panel';
import { NewBackupPopup } from '../src/renderer/dev/workbench/templates/multi-group-popup';
import { NotebookPicker } from '../src/renderer/dev/workbench/templates/menus-and-lists';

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

it('quick picker: the arrow keys keep the lit row in view', () => {
  const into = vi.fn();
  Element.prototype.scrollIntoView = into;
  const notebooks = ['a', 'b', 'c'].map((id) => ({ id, name: `Notebook ${id}`, description: '', notes: 1 }));
  const onPick = vi.fn();
  render(<EscCloseProvider><NotebookPicker notebooks={notebooks} currentId="a" onPick={onPick} onRemove={noop} onAdd={noop} onClose={noop} /></EscCloseProvider>);
  const box = screen.getByLabelText('Jump to notebook');
  fireEvent.keyDown(box, { key: 'ArrowDown' });
  expect(into.mock.contexts[0]).toHaveTextContent('Notebook b');
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith('b');
});
