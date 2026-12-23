// @vitest-environment jsdom
// What the new-chat form shows for a model: nothing that was deleted, a pick at once, and a way in when nothing is ready.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor, act, render, screen, cleanup, fireEvent } from '@testing-library/react';

const store = new Map<string, string>();
Object.defineProperty(window, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(),
} });

import { useNewSessionForm, NewSessionFields } from '../src/renderer/components/NewSessionForm';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { LOCAL_MODELS_CHANGED_EVENT } from '../src/shared/model-manager-types';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';

const LOCAL = { id: 'local', type: 'local-engine', label: 'Local models', ready: true };
const row = { id: 'Tiny-Q4_K_M', providerId: 'local', label: 'Tiny' };
function bridge(providers: () => Promise<unknown[]>, catalog: () => Promise<unknown[]>, claude = 'signed-in') {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    claudeCode: { status: vi.fn(async () => ({ state: claude })) },
    providers: { list: vi.fn(providers), catalog: vi.fn(catalog) },
    models: { onDownloadProgress: () => () => {}, installed: vi.fn(async () => []) },
    folders: { list: vi.fn(async () => []) },
  };
}
afterEach(() => { cleanup(); store.clear(); delete (window as any).claude; });

describe('new-chat form, models', () => {
  it('drops a model deleted while the form is on screen', async () => {
    let rows: unknown[] = [row];
    bridge(async () => [LOCAL], async () => rows);
    store.set('youcoded-runtime-default', 'native');
    store.set('youcoded-last-binding', JSON.stringify({ providerId: 'local', modelId: row.id }));
    const { result } = renderHook(() => useNewSessionForm({ active: true }));
    await waitFor(() => expect(result.current.createBlocked).toBe(false));
    rows = [];
    act(() => { window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT)); });
    await waitFor(() => expect(result.current.modelChoice).toBeNull());
    expect(result.current.createBlocked).toBe(true);
  });

  it('shows a picked model while the lists are still loading', async () => {
    bridge(() => new Promise(() => {}), () => new Promise(() => {}));
    const { result } = renderHook(() => useNewSessionForm({ active: true }));
    act(() => result.current.applyModelChoice({ runtime: 'native', providerId: 'local', modelId: row.id }));
    expect(result.current.modelChoice).toEqual({ runtime: 'native', providerId: 'local', modelId: row.id });
    expect(result.current.createBlocked).toBe(false);
  });

  it('with Claude Code missing and nothing ready, offers how to power answers', async () => {
    bridge(async () => [], async () => [], 'not-installed');
    const onManageModels = vi.fn();
    function Host() {
      const form = useNewSessionForm({ active: true });
      return <NewSessionFields form={form} onManageModels={onManageModels} />;
    }
    render(<Host />);
    expect(await screen.findByText('Choose how answers are powered')).toBeInTheDocument();
    expect(screen.queryByText(/Claude Code isn.t installed/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Choose' }));
    expect(onManageModels).toHaveBeenCalled();
  });

  it('stops asking how to power answers once a model was connected in Settings over the form', async () => {
    let providers: unknown[] = [];
    bridge(async () => providers, async () => (providers.length ? [row] : []), 'not-installed');
    function Form() {
      const form = useNewSessionForm({ active: true });
      return <NewSessionFields form={form} />;
    }
    function Settings({ open }: { open: boolean }) { useEscClose(open, () => {}); return null; }
    const app = (open: boolean) => <EscCloseProvider><Form /><Settings open={open} /></EscCloseProvider>;
    const view = render(app(false));
    expect(await screen.findByText('Choose how answers are powered')).toBeInTheDocument();
    view.rerender(app(true));
    providers = [LOCAL];
    view.rerender(app(false));
    expect(await screen.findByText(/Claude Code isn.t installed/)).toBeInTheDocument();
    expect(screen.queryByText('Choose how answers are powered')).toBeNull();
  });

  // Another device changes the lists without telling this page; coming back to the window re-reads them.
  it('drops a model deleted on another device when the window regains focus', async () => {
    let rows: unknown[] = [row];
    bridge(async () => [LOCAL], async () => rows);
    store.set('youcoded-runtime-default', 'native');
    store.set('youcoded-last-binding', JSON.stringify({ providerId: 'local', modelId: row.id }));
    const { result } = renderHook(() => useNewSessionForm({ active: true }));
    await waitFor(() => expect(result.current.createBlocked).toBe(false));
    rows = [];
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(result.current.modelChoice).toBeNull());
  });

  it('stops asking how to power answers when the window regains focus with something set up', async () => {
    let providers: unknown[] = [];
    bridge(async () => providers, async () => (providers.length ? [row] : []), 'not-installed');
    function Form() {
      const form = useNewSessionForm({ active: true });
      return <NewSessionFields form={form} />;
    }
    render(<Form />);
    expect(await screen.findByText('Choose how answers are powered')).toBeInTheDocument();
    providers = [LOCAL];
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText(/Claude Code isn.t installed/)).toBeInTheDocument();
  });

  it('an open model list re-reads when the window regains focus', async () => {
    let rows: unknown[] = [row];
    bridge(async () => [LOCAL], async () => rows);
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('Tiny')).toBeInTheDocument();
    rows = [];
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.queryByText('Tiny')).toBeNull());
  });
});
