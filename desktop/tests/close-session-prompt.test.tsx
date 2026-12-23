// @vitest-environment jsdom
// The close prompt is Session details. Pinned, because easy to undo by accident:
//   1. Nothing is written until Close session; the caller writes a DELTA, so Cancel leaves nothing behind.
//   2. Reserved flags PRELOAD and round-trip, so un-pinning CLEARS them.
//   3. Enter closes only from outside the controls; on a tag, switch or "+ New tag" it belongs to the control.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import CloseSessionPrompt, { closeStops } from '../src/renderer/components/CloseSessionPrompt';

afterEach(cleanup);

const TAGS = [
  { id: 'tag_work', label: 'work', color: 'tag-blue', archived: false, createdAt: '' },
  { id: 'tag_bug', label: 'bug', color: 'tag-red', archived: false, createdAt: '' },
];

function mockWindowClaude(meta: Record<string, unknown>) {
  (window as any).claude = {
    session: { getMeta: vi.fn().mockResolvedValue(meta) },
    tags: { list: vi.fn().mockResolvedValue(TAGS), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    on: {},
  };
}

function mount(onConfirm = vi.fn()) {
  render(
    <CloseSessionPrompt
      open
      sessionName="fix chat scroll stick"
      sessionId="sess-1"
      onCancel={() => {}}
      onCloseAnyway={() => {}}
      onConfirm={onConfirm}
    />,
  );
  return onConfirm;
}

describe('CloseSessionPrompt', () => {
  beforeEach(() => vi.clearAllMocks());

  it('opens on the Session details cards — name, note, tags in place, no second editor', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    mount();
    expect(await screen.findByText('No tags on this session yet')).toBeInTheDocument();
    expect(screen.getByText('fix chat scroll stick')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add a note/ })).toBeInTheDocument();
    // The tag search is right there — no "Edit tags and note" step in front of it.
    expect(screen.getByPlaceholderText('Search or create a tag…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit tags and note' })).toBeNull();
  });

  it('puts Pin to top and Mark complete under their own label, not under Tags', async () => {
    // close-session-1#CS-1: "weird for them to fall under the "tags" subheader".
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    mount();
    const label = await screen.findByText('In your lists');
    const card = label.parentElement!;
    expect(card).toContainElement(screen.getByRole('switch', { name: 'Pin to top' }));
    expect(card).toContainElement(screen.getByRole('switch', { name: 'Mark complete' }));
    expect(screen.getByText('Tags').parentElement).not.toContainElement(screen.getByRole('switch', { name: 'Pin to top' }));
  });

  it('shows what is already applied: the pin, the tag and the note', async () => {
    mockWindowClaude({ tags: ['tag_work'], note: 'blocked on the gh dead-end', supported: true, flags: { priority: true } });
    mount();
    expect(await screen.findByRole('button', { name: 'Edit work' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Pin to top' })).toHaveAttribute('aria-checked', 'true');
    // Rendered in typographic quotes, so match on substring rather than equality.
    expect(screen.getByText(/blocked on the gh dead-end/)).toBeInTheDocument();
  });

  it('writes nothing while editing; Close session sends the tag and note changes as one delta', async () => {
    mockWindowClaude({ tags: ['tag_work'], note: '', supported: true, flags: {} });
    const onConfirm = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove work' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add bug' }));
    fireEvent.click(screen.getByRole('button', { name: /Add a note/ }));
    const box = screen.getByRole('textbox', { name: 'Note' });
    fireEvent.change(box, { target: { value: 'parked until the release' } });
    fireEvent.blur(box);
    expect(onConfirm).not.toHaveBeenCalled();
    expect((window as any).claude.session.setTag).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Close session' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      addTagIds: ['tag_bug'], removeTagIds: ['tag_work'], note: 'parked until the release', noteChanged: true,
    });
  });

  it('Enter on a focused tag opens it, and does not close the session', async () => {
    mockWindowClaude({ tags: ['tag_work'], note: '', supported: true, flags: {} });
    const onConfirm = mount();
    const tag = await screen.findByRole('button', { name: 'Edit work' });
    tag.focus();
    fireEvent.keyDown(tag, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(await screen.findByText('Edit “work”')).toBeInTheDocument();
    // From outside any control, Enter still closes.
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('clears a preloaded Priority when the user un-toggles it', async () => {
    // The regression the flag-delta contract exists for: under the old
    // set-only shape this emitted nothing and Priority stayed applied.
    mockWindowClaude({ tags: [], note: '', supported: true, flags: { priority: true } });
    const onConfirm = mount();
    fireEvent.click(await screen.findByRole('switch', { name: 'Pin to top' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close session' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onConfirm.mock.calls[0][0].flags).toEqual({ priority: false });
  });

  it('sends nothing for a flag the user never touched', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: { priority: true } });
    const onConfirm = mount();
    await screen.findByRole('switch', { name: 'Pin to top' });
    fireEvent.click(screen.getByRole('button', { name: 'Close session' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    // A delta, not a snapshot — an untouched flag must not be rewritten.
    expect(onConfirm.mock.calls[0][0].flags).toEqual({});
  });

  // The header comes from the shared Dialog shell (so the ✕ exists).
  it('uses the shared header and a real switch for "Don\'t show again"', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    // jsdom here has no localStorage; install a Map-backed stub (same shape
    // handle-prompt.test.tsx uses) so the suppress write can be observed.
    const store = new Map<string, string>();
    const stub = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    };
    Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true, writable: true });
    (window as any).localStorage = stub;
    const onConfirm = mount();
    await screen.findByText('No tags on this session yet');
    expect(screen.getByRole('heading', { name: 'Close session' })).toBeInTheDocument();
    expect(screen.getByText('fix chat scroll stick')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close Close session' })).toBeInTheDocument();

    const sw = screen.getByRole('switch', { name: "Don't show again" });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(sw);
    expect(sw).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Close session' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    // The switch still drives the suppress flag the caller reads on the next close.
    expect(store.get('youcoded-close-prompt-disabled')).toBe('1');
  });

  it('Enter honours "Don\'t show again", the same as the button', async () => {
    // Enter must write the suppress flag too.
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    const store = new Map<string, string>();
    const stub = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() };
    Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true, writable: true });
    const onConfirm = mount();
    fireEvent.click(await screen.findByRole('switch', { name: "Don't show again" }));
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(store.get('youcoded-close-prompt-disabled')).toBe('1');
  });

  it('marks complete from the toggle at the bottom', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    const onConfirm = mount();
    fireEvent.click(await screen.findByRole('switch', { name: 'Mark complete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close session' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onConfirm.mock.calls[0][0].flags).toEqual({ complete: true });
  });
});

// The Enter that confirms a composed word in an input method must not create the tag.
describe('creating a tag while an input method is composing', () => {
  it('waits for the Enter that is not confirming a composed word', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    mount();
    const field = await screen.findByPlaceholderText('Search or create a tag…');
    fireEvent.change(field, { target: { value: 'にほん' } });
    const create = (window as any).claude.tags.create as ReturnType<typeof vi.fn>;
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(create).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(create).toHaveBeenCalled());
  });
});

describe('CloseSessionPrompt with messages still waiting', () => {
  // The queue lives only while the chat is open: closing drops it, and nothing said so.
  it('says they will not be sent', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    render(<CloseSessionPrompt open waitingMessages={2} sessionId="sess-1" onCancel={() => {}} onCloseAnyway={() => {}} onConfirm={vi.fn()} />);
    expect(await screen.findByText('2 waiting messages won’t be sent.')).toBeInTheDocument();
    cleanup();
    render(<CloseSessionPrompt open waitingMessages={1} sessionId="sess-1" onCancel={() => {}} onCloseAnyway={() => {}} onConfirm={vi.fn()} />);
    expect(await screen.findByText('1 waiting message won’t be sent.')).toBeInTheDocument();
  });
});

// Closing a chat that was still working threw the work away with no word.
describe('closing a chat that is busy', () => {
  it('reads what would be cut off from the status dot', () => {
    expect(closeStops('green')).toBe('working');
    expect(closeStops('red')).toBe('waiting');
    expect(closeStops('gray', true)).toBe('working');
    expect(closeStops('blue')).toBeUndefined();
    expect(closeStops(undefined)).toBeUndefined();
  });

  it('says so in the prompt', async () => {
    mockWindowClaude({ tags: [], note: '', supported: true, flags: {} });
    const props = { open: true, sessionName: 'a', sessionId: 'sess-1', onCancel: () => {}, onCloseAnyway: () => {}, onConfirm: vi.fn() };
    const { rerender } = render(<CloseSessionPrompt {...props} stops="working" />);
    expect(await screen.findByText(/Still working\. Closing stops it\./)).toBeInTheDocument();
    rerender(<CloseSessionPrompt {...props} stops="waiting" />);
    expect(screen.getByText(/Waiting for you\. Closing stops it\./)).toBeInTheDocument();
    rerender(<CloseSessionPrompt {...props} />);
    expect(screen.queryByText(/Closing stops it/)).toBeNull();
  });
});

describe('CloseSessionPrompt for a terminal', () => {
  // Nothing of a terminal is saved, but its tab can still be renamed from here.
  it('keeps the rename pencil and offers no note or tags', async () => {
    mockWindowClaude({ tags: [], note: '', supported: false, unsupportedReason: 'Terminals are not saved.', renamable: true });
    mount();
    expect(await screen.findByRole('button', { name: 'Rename fix chat scroll stick' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add a note/ })).toBeNull();
    expect(screen.queryByPlaceholderText('Search or create a tag…')).toBeNull();
  });
});
