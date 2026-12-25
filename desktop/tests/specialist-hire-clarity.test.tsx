// @vitest-environment jsdom
// The hire card names the model Yes will spend on, and the specialist form is not lost to Escape or a closed window.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { hireWords, type HireInput } from '../src/renderer/components/ask-card/hire-words';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import SpecialistsSection from '../src/renderer/components/SpecialistsSection';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { SPECIALIST_SETTINGS_EVENT, SPECIALIST_DEFAULTS_CHANGED_EVENT } from '../src/renderer/components/SpecialistModelUnavailable';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { PermissionBroker } from '../src/main/harness/permission-broker';
import { automaticDelegatedModels } from '../src/main/harness/specialists/delegated-models';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { SpecialistDefinitionView } from '../src/shared/types';
import { nativeModelLabel } from '../src/shared/native-model-label';

afterEach(() => { cleanup(); delete (window as any).claude; });

const view = (over: Partial<SpecialistDefinitionView> = {}): SpecialistDefinitionView => ({
  id: 'editor', displayName: 'Editor', description: 'd', charter: 'read-write', allowedTools: ['Read', 'Edit'],
  source: 'personal', grantScope: 'user', path: '/p/editor.md', warnings: [], offered: true, ...over,
});

function bridge(tiers: unknown = { budget: null, frontier: null }) {
  const specialists = {
    getDelegatedModels: vi.fn().mockResolvedValue(tiers),
    list: vi.fn().mockResolvedValue({ definitions: [view()], skipped: [], folders: { personal: '/p', claudeUser: '/c' } }),
    save: vi.fn().mockResolvedValue({ ok: true, id: 'editor' }),
    read: vi.fn(), setDelegatedModel: vi.fn(), delete: vi.fn(),
  };
  (window as any).claude = {
    specialists, providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    shell: { openPath: vi.fn() }, capabilities: DESKTOP_WINDOW_CAPABILITIES,
  };
  return specialists;
}

const hire = { description: 'x', agent: 'editor', prompt: 'y', work_dir: '.' };
const card = () => screen.getByTestId('specialist-envelope');
const HireCard = (props: HireInput) => <div data-testid="specialist-envelope">{hireWords(props).thing}</div>;
const envelope = (props: Partial<HireInput> = {}) => render(<HireCard input={hire} definition={view()} cwd="/w/proj" {...props} />);

describe('the hire card’s model line', () => {
  it('a file with no model line runs on the budget model, and names it', async () => {
    bridge({ budget: { providerId: 'p', modelId: 'cheap', label: 'Cheap One' }, frontier: null });
    envelope();
    await waitFor(() => expect(card().textContent).toContain('The budget model from'));
    expect(card().textContent).toContain('Cheap One');
    expect(card().textContent).not.toMatch(/this conversation's model/i);
  });

  it('nothing chosen: names the model the chat’s provider gets', async () => {
    bridge();
    envelope({ automaticModels: automaticDelegatedModels('openrouter') });
    await waitFor(() => expect(card().textContent).toContain('the budget model for'));
    // Names the model that will be paid for.
    const id = automaticDelegatedModels('openrouter').budget!;
    expect(card().textContent).toContain(nativeModelLabel(id) || id);
    expect(card().textContent).not.toContain('will not start');
  });

  it('nothing chosen and none for this provider: says it will not start, with the way to choose one', async () => {
    const api = bridge();
    const opened = vi.fn();
    window.addEventListener(SPECIALIST_SETTINGS_EVENT, opened);
    envelope({ automaticModels: automaticDelegatedModels('my-own-server') });
    await waitFor(() => expect(card().textContent).toContain('so it will not'));
    fireEvent.click(screen.getByRole('button', { name: 'Choose specialist models' }));
    expect(opened).toHaveBeenCalled();
    // Choosing one in Settings updates the card that is still waiting.
    api.getDelegatedModels.mockResolvedValue({ budget: { providerId: 'p', modelId: 'cheap', label: 'Cheap One' }, frontier: null });
    window.dispatchEvent(new CustomEvent(SPECIALIST_DEFAULTS_CHANGED_EVENT, { detail: { tier: 'budget' } }));
    await waitFor(() => expect(card().textContent).toContain('Cheap One'));
    window.removeEventListener(SPECIALIST_SETTINGS_EVENT, opened);
  });

  it('“parent” is this conversation’s model', async () => {
    bridge();
    envelope({ input: { ...hire, model: 'parent' } });
    expect(card().textContent).toContain("This conversation's model");
  });

  it('the ask carries the providers’ automatic models to the card', async () => {
    const broker = new PermissionBroker();
    const events: any[] = [];
    broker.on('hook-event', (e) => events.push(e));
    void broker.ask({ sessionId: 's', toolName: 'Task', toolInput: hire, denyListed: false, automaticModels: {} });
    expect(hookEventToAction(events[0])).toMatchObject({ type: 'PERMISSION_REQUEST', automaticModels: {} });
    broker.cancelSession('s');
  });
});

it('a helper with no shell is badged “can edit files”, never “run commands”', async () => {
  bridge();
  const tool = { toolUseId: 't', toolName: 'Task', input: hire, status: 'complete' } as any;
  const { container } = render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);
  fireEvent.click(screen.getByTestId('tool-card-chevron').closest('button')!);
  await waitFor(() => expect(container.textContent).toContain('can edit files'));
  expect(container.textContent).not.toContain('run commands');
});

describe('the specialist form is not thrown away', () => {
  const draw = () => render(<EscCloseProvider><SpecialistsSection cwd="hire-clarity" /></EscCloseProvider>);
  const openForm = async () => {
    await screen.findByTestId('specialist-row-editor');
    fireEvent.click(screen.getByRole('button', { name: 'New specialist' }));
  };
  const typeName = (v: string) => fireEvent.change(screen.getByLabelText('Name'), { target: { value: v } });
  const escape = () => fireEvent.keyDown(window, { key: 'Escape' });

  it('Escape closes an untouched form, and asks before discarding a typed one', async () => {
    bridge();
    draw();
    await openForm();
    escape();
    await waitFor(() => expect(screen.queryByTestId('specialist-editor')).toBeNull());

    await openForm();
    typeName('Proofer');
    escape();
    expect(await screen.findByText('Discard your changes?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Proofer');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('specialist-editor')).toBeNull());
  });

  it('keeps what was typed when the whole page goes away, and saving marks the new row', async () => {
    bridge();
    const first = draw();
    await openForm();
    typeName('Editor');
    first.unmount();

    draw();
    expect((await screen.findByLabelText('Name') as HTMLInputElement).value).toBe('Editor');
    fireEvent.click(screen.getByRole('button', { name: 'Add specialist' }));
    const row = await screen.findByTestId('specialist-row-editor');
    await waitFor(() => expect(within(row).getByRole('status').textContent).toContain('Added. Ask your assistant'));
    expect(screen.queryByTestId('specialist-editor')).toBeNull();
  });
});
