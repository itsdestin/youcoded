// @vitest-environment jsdom
// The quick-chip EDIT surface: a chip can be rewritten in place without breaking the row's pointer drag,
// and QuickChips keeps no default list of its own — the row stays empty both while loading and after the
// user deleted every chip.

import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent, waitFor } from '@testing-library/react';
import QuickChips from '../src/renderer/components/QuickChips';
import { SkillProvider } from '../src/renderer/state/skill-context';
import type { ChipConfig } from '../src/shared/types';

const CHIPS: ChipConfig[] = [
  { skillId: 'journaling-assistant', label: 'Journal', prompt: "let's journal" },
  { label: 'Git Status', prompt: 'run git status' },
];

let setChips: ReturnType<typeof vi.fn>;

function setupWindowClaude(chips: ChipConfig[], getChips?: () => Promise<ChipConfig[]>) {
  setChips = vi.fn().mockResolvedValue(undefined);
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.claude = {
    skills: {
      list: vi.fn().mockResolvedValue([]),
      getFavorites: vi.fn().mockResolvedValue([]),
      getCuratedDefaults: vi.fn().mockResolvedValue([]),
      getChips: getChips ?? vi.fn().mockResolvedValue(chips),
      setChips,
      setFavorite: vi.fn().mockResolvedValue(undefined),
      setOverride: vi.fn().mockResolvedValue(undefined),
      publish: vi.fn().mockResolvedValue({ prUrl: '' }),
    },
  };
}

async function mount() {
  await act(async () => {
    render(
      <SkillProvider>
        <QuickChips onChipTap={() => {}} />
      </SkillProvider>,
    );
  });
}

const openEditor = () => fireEvent.click(screen.getByLabelText('Edit quick chips'));
const row = (i: number) => document.querySelector(`[data-chip-idx="${i}"]`) as HTMLElement;
// Editing opens from the chip's pencil (pick-menus-4#PM4-1), not the chip itself — the
// chip is the drag handle.
const pencil = (label: string) => screen.getByLabelText(`Edit ${label}`);

// jsdom implements neither pointer-capture method, and the drag path calls
// setPointerCapture on every pointerdown — without these the drag test still
// passes but leaves an unhandled rejection behind it.
beforeEach(() => {
  (Element.prototype as any).setPointerCapture = vi.fn();
  (Element.prototype as any).releasePointerCapture = vi.fn();
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('quick chips — editing an existing chip', () => {
  beforeEach(() => setupWindowClaude(CHIPS));

  it('the pencil opens the chip\'s edit page with its current label and prompt', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    expect(screen.getByLabelText('Chip name')).toHaveValue('Git Status');
    expect(screen.getByLabelText('Chip message')).toHaveValue('run git status');
  });

  it('saving writes the new prompt back and keeps every other chip', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    fireEvent.change(screen.getByLabelText('Chip message'), {
      target: { value: 'run git status --short and summarize' },
    });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(setChips).toHaveBeenCalledTimes(1));
    expect(setChips.mock.calls[0][0]).toEqual([
      CHIPS[0],
      { label: 'Git Status', prompt: 'run git status --short and summarize' },
    ]);
  });

  // The whole point of spreading the existing chip on save: skillId is what the
  // uninstall cascade matches on, so a tuned skill chip must stay bound to it.
  it('editing a skill-backed chip preserves its skillId', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Journal'));
    fireEvent.change(screen.getByLabelText('Chip message'), { target: { value: 'journal with me' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(setChips).toHaveBeenCalledTimes(1));
    expect(setChips.mock.calls[0][0][0]).toEqual({
      skillId: 'journaling-assistant', label: 'Journal', prompt: 'journal with me',
    });
  });

  it('Cancel discards the edit and writes nothing', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    fireEvent.change(screen.getByLabelText('Chip message'), { target: { value: 'clobbered' } });
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByLabelText('Chip message')).toBeNull();
    expect(setChips).not.toHaveBeenCalled();
  });

  // Chips are drag handles. A pointer run that passes the 5px threshold must not
  // also count as a click on the chip's pencil — every reorder would end in an
  // accidental edit page.
  it('a drag does not open the chip it dropped', async () => {
    await mount();
    openEditor();
    const r = row(1);
    fireEvent.pointerDown(r, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(r, { clientX: 0, clientY: 40 });
    fireEvent.pointerUp(r, { clientX: 0, clientY: 40 });
    fireEvent.click(r);
    expect(screen.queryByLabelText('Chip message')).toBeNull();
  });

  // Remove asks first, in place.
  it('Remove on the edit page asks first, then deletes that chip and returns to the shelves', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Journal'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText('Remove “Journal” from your quick chips?')).toBeInTheDocument();
    expect(setChips).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' })); // the confirm
    await waitFor(() => expect(setChips).toHaveBeenCalledTimes(1));
    expect(setChips.mock.calls[0][0]).toEqual([CHIPS[1]]);
    // The page leaves only once the save has answered, which is after the save was asked for.
    await waitFor(() => expect(screen.queryByLabelText('Chip message')).toBeNull());
  });

  it('Keep it backs out of removing and writes nothing', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Journal'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(setChips).not.toHaveBeenCalled();
  });

  // Like the tag box's Create, Save never greys out: pressed with a box empty, it says why under
  // that box and saves nothing (guide: "a disabled control says why").
  it('an empty name or message is not saved, and says why', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    fireEvent.change(screen.getByLabelText('Chip message'), { target: { value: '   ' } });
    expect(screen.getByText('Save')).toBeEnabled();
    fireEvent.click(screen.getByText('Save'));
    // Exactly one error shows, and it is the message one (key word, not the sentence). Counting
    // alerts also proves the name-box error is NOT showing without matching its wording.
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toMatch(/sends/i);
    expect(screen.getByLabelText('Chip message')).toBeInTheDocument(); // still on the page
    expect(setChips).not.toHaveBeenCalled();
  });
});

describe('quick chips — the row shows the store, not a hardcoded fallback', () => {
  it('renders no chips while the store is still loading', async () => {
    let release: (c: ChipConfig[]) => void = () => {};
    setupWindowClaude([], () => new Promise((res) => { release = res; }));
    await mount();
    // Pre-load: the old code painted seven built-in chips here.
    expect(screen.queryByText('Journal')).toBeNull();
    expect(screen.getByLabelText('Edit quick chips')).toBeTruthy();
    await act(async () => { release(CHIPS); });
    expect(screen.getByText('Journal')).toBeTruthy();
  });

  it('a user who deleted every chip keeps an empty row, not the defaults back', async () => {
    setupWindowClaude([]);
    await mount();
    expect(screen.queryByText('Journal')).toBeNull();
    expect(screen.queryByText('Git Status')).toBeNull();
    // The editor and the row now agree — both show nothing.
    openEditor();
    expect(document.querySelector('[data-chip-idx]')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Add a chip' })).toBeTruthy();
  });

  // vocab-chips-2#D-3: "Add a chip" is a titled box inside the shown shelf, like "Add a tag";
  // Enter opens the add page with the typed name filled in.
  it('the "Add a chip" box sits inside the shown shelf and Enter opens the add page with its name', async () => {
    setupWindowClaude(CHIPS);
    await mount();
    openEditor();
    const shown = document.querySelector('[data-shelf="shown"]')!;
    const box = screen.getByRole('textbox', { name: 'Add a chip' });
    expect(shown).toContainElement(box);
    fireEvent.change(box, { target: { value: 'Standup' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByLabelText('Chip name')).toHaveValue('Standup');
  });
});

// pick-menus-4#PM4-1: a chip can be kept but "set aside" — saved, off the row.
describe('quick chips — set aside', () => {
  it('a set-aside chip stays in the editor but not on the row above the message box', async () => {
    setupWindowClaude([CHIPS[0], { ...CHIPS[1], hidden: true }]);
    await mount();
    expect(screen.getByText('Journal')).toBeTruthy();
    expect(screen.queryByText('Git Status')).toBeNull();
    openEditor();
    const aside = document.querySelector('[data-shelf="aside"]')!;
    expect(aside.textContent).toContain('Git Status');
  });

  it('switching "Show above the message box" off saves the chip as set aside', async () => {
    setupWindowClaude(CHIPS);
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    fireEvent.click(screen.getByRole('switch', { name: 'Show above the message box' }));
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(setChips).toHaveBeenCalledTimes(1));
    expect(setChips.mock.calls[0][0][1]).toEqual({ label: 'Git Status', prompt: 'run git status', hidden: true });
  });

  it('dragging a chip onto the Set aside shelf sets it aside', async () => {
    setupWindowClaude(CHIPS);
    await mount();
    openEditor();
    const aside = document.querySelector('[data-shelf="aside"]') as HTMLElement;
    // jsdom has no layout: say the drop point is over the empty Set aside shelf.
    (document as any).elementFromPoint = () => aside;
    const r = row(0);
    fireEvent.pointerDown(r, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(r, { clientX: 0, clientY: 60 });
    fireEvent.pointerUp(r, { clientX: 0, clientY: 60 });
    await waitFor(() => expect(setChips).toHaveBeenCalledTimes(1));
    expect(setChips.mock.calls[0][0]).toEqual([CHIPS[1], { ...CHIPS[0], hidden: true }]);
  });

  // A press, a move past the drag threshold and a release on the chip's own spot must move nothing.
  it('dropping a chip back on itself moves nothing and saves nothing', async () => {
    setupWindowClaude(CHIPS);
    await mount();
    openEditor();
    const r = row(0);
    (document as any).elementFromPoint = () => r;
    fireEvent.pointerDown(r, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(r, { clientX: 0, clientY: 10 });
    fireEvent.pointerUp(r, { clientX: 0, clientY: 10 });
    await act(async () => {}); // let any save the drop started run
    expect(setChips).not.toHaveBeenCalled();
  });
});

describe('quick chips — a save that fails', () => {
  beforeEach(() => { setupWindowClaude(CHIPS); vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it('keeps the form open, says so, and Try again saves what the form holds now', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    setChips.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.change(screen.getByLabelText('Chip name'), { target: { value: 'Status' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(screen.getByText("Couldn't save your quick chips.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Chip name'), { target: { value: 'Repo' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(setChips).toHaveBeenLastCalledWith([CHIPS[0], { label: 'Repo', prompt: 'run git status' }]);
    expect(screen.queryByLabelText('Chip name')).toBeNull();
    expect(screen.queryByText("Couldn't save your quick chips.")).toBeNull();
  });

  it('says so when a removal fails, on the same page', async () => {
    await mount();
    openEditor();
    fireEvent.click(pencil('Git Status'));
    setChips.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove' })); });
    expect(screen.getByText("Couldn't save your quick chips.")).toBeInTheDocument();
    expect(screen.getByLabelText('Chip name')).toBeInTheDocument();
  });
});
