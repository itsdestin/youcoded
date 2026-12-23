// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ResumeOptionsForm, useResumeOptions } from '../src/renderer/components/ResumeOptions';
import type { PastSession } from '../src/shared/types';
import { REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

afterEach(cleanup);

it('passes the selected saved title separately from the runtime creation placeholder', async () => {
  const row = { sessionId: 'saved-id', name: 'My saved research', projectSlug: 'project',
    projectPath: '/project', provider: 'claude', lastModified: 1 } as PastSession;
  const onResume = vi.fn().mockResolvedValue(true);
  function Choice() {
    const options = useResumeOptions('sonnet');
    return <button onClick={() => { void options.resume(row, onResume); }}>Resume saved conversation</button>;
  }
  render(<Choice />);
  fireEvent.click(screen.getByRole('button', { name: 'Resume saved conversation' }));
  await waitFor(() => expect(onResume).toHaveBeenCalledWith('saved-id', 'project', '/project',
    'sonnet', false, false, 'claude', undefined, 'My saved research'));
});

it.each([[false, 'no switch'], [true, 'a switch that starts off']])('Skip permissions unlocked=%s: %s', async (unlocked) => {
  (window as any).claude = { capabilities: REMOTE_SCREEN_CAPABILITIES, providers: { list: async () => [], catalog: async () => [] }, models: { onDownloadProgress: () => () => {} } };
  const row = { sessionId: 'c1', name: 'Chat', projectSlug: 'p', projectPath: '/p', provider: 'claude', lastModified: 1 } as PastSession;
  const onResume = vi.fn().mockResolvedValue(true);
  function Form() {
    const options = useResumeOptions('sonnet', unlocked);
    return <ResumeOptionsForm session={row} options={options} onResume={() => { void options.resume(row, onResume); }} />;
  }
  render(<Form />);
  const toggle = screen.queryByRole('switch', { name: 'Skip permissions' });
  expect(toggle?.getAttribute('aria-checked') ?? null).toBe(unlocked ? 'false' : null);
  fireEvent.click(screen.getByRole('button', { name: 'Resume session' }));
  await waitFor(() => expect(onResume).toHaveBeenCalled());
  expect(onResume.mock.calls[0][4]).toBe(false);
  delete (window as any).claude;
});

it('resuming a native conversation from a phone still offers the native models: the computer resumes it', async () => {
  (window as any).claude = {
    capabilities: REMOTE_SCREEN_CAPABILITIES,
    providers: { list: async () => [{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }], catalog: async () => [{ id: 'nimbus-1', providerId: 'cloud', label: 'Nimbus Native One' }] },
    models: { onDownloadProgress: () => () => {} },
  };
  const row = { sessionId: 'n1', name: 'Native chat', projectSlug: 'p', projectPath: '/p', provider: 'native', lastModified: 1 } as PastSession;
  function Form() {
    const options = useResumeOptions('sonnet');
    return <ResumeOptionsForm session={row} options={options} onResume={() => {}} />;
  }
  render(<Form />);
  fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
  fireEvent.change(await screen.findByLabelText('Search all models'), { target: { value: 'Nimbus' } });
  expect(await screen.findByText('Nimbus Native One')).toBeTruthy();
  delete (window as any).claude;
});

it('says why Resume is greyed: no model picked, or the last one is not set up here', async () => {
  const providers = [{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }];
  const catalog = [{ id: 'nimbus-1', providerId: 'cloud', label: 'Nimbus' }];
  (window as any).claude = {
    capabilities: REMOTE_SCREEN_CAPABILITIES,
    providers: { list: async () => providers, catalog: async () => catalog },
    models: { onDownloadProgress: () => () => {} },
  };
  const native = (sessionId: string, modelId?: string) => ({ sessionId, name: 'c', projectSlug: 'p', projectPath: '/p', provider: 'native', lastModified: 1,
    ...(modelId ? { lastUsedModel: { modelId, providerType: 'openrouter', providerLabel: 'Cloud' } } : {}) }) as PastSession;
  function Form({ row }: { row: PastSession }) {
    const options = useResumeOptions('sonnet');
    return <ResumeOptionsForm session={row} options={options} onResume={() => {}} />;
  }
  const view = render(<Form row={native('gone', 'retired-9')} />);
  expect(await screen.findByText('Its last model isn’t set up here. Pick one to resume.')).toBeTruthy();
  view.unmount();
  const none = render(<Form row={native('never')} />);
  expect(screen.getByText('Pick a model to resume.')).toBeTruthy();
  none.unmount();
  render(<Form row={native('here', 'nimbus-1')} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Resume session' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByText(/to resume\./)).toBeNull();
  delete (window as any).claude;
});
