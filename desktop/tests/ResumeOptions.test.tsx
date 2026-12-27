// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ResumeOptionsForm, useResumeOptions } from '../src/renderer/components/ResumeOptions';
import { takeSkipChoice } from '../src/renderer/state/skip-choice';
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

// WHY (Destin, 2026-12-21, "always reopen with same permissions settings"): only a switch the person set may beat the chat's own mode, so the screen has to say which it was.
it('says when the person set Skip permissions for this resume, and nothing when the switch is only the default', async () => {
  const row = { sessionId: 'saved-id', name: 'N', projectSlug: 'p', projectPath: '/p', provider: 'claude', lastModified: 1 } as PastSession;
  const onResume = vi.fn().mockResolvedValue(true);
  function Choice() {
    const options = useResumeOptions('sonnet', true);
    return (<>
      <button onClick={() => options.setDangerous(false)}>switch off</button>
      <button onClick={() => { void options.resume(row, onResume); }}>go</button>
      <button onClick={() => options.resetFor(row)}>another row</button>
    </>);
  }
  render(<Choice />);
  const go = async () => { onResume.mockClear(); fireEvent.click(screen.getByRole('button', { name: 'go' })); await waitFor(() => expect(onResume).toHaveBeenCalled()); return takeSkipChoice('saved-id'); };
  expect(await go()).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'switch off' }));
  expect(await go()).toBe(true);
  expect(onResume.mock.calls[0][4]).toBe(false);
  expect(takeSkipChoice('saved-id')).toBe(false);   // read once
  fireEvent.click(screen.getByRole('button', { name: 'another row' }));
  expect(await go()).toBe(false);
});

// WHY (2026-12-21): the switch shows what will really happen, so one tap is an explicit choice, turning it off included.
it('the switch starts on what the chat will really do, shows nothing while that is read, and resumes meanwhile without choosing', async () => {
  let answer!: (v: { skipPermissions: boolean | null }) => void;
  (window as any).claude = { providers: { list: async () => [], catalog: async () => [] }, models: { onDownloadProgress: () => () => {} }, session: { resumeMode: vi.fn(() => new Promise((r) => { answer = r; })) } };
  const row = { sessionId: 'saved-id', name: 'N', projectSlug: 'p', projectPath: '/p', provider: 'claude', lastModified: 1 } as PastSession;
  const onResume = vi.fn().mockResolvedValue(true);
  function Form() {
    const options = useResumeOptions('sonnet', true);
    return <ResumeOptionsForm session={row} options={options} onResume={() => { void options.resume(row, onResume); }} />;
  }
  render(<Form />);
  const toggle = () => screen.getByRole('switch', { name: 'Skip permissions' });
  expect(toggle().closest('.invisible')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Resume session' }));
  await waitFor(() => expect(onResume).toHaveBeenCalled());
  expect(takeSkipChoice('saved-id')).toBe(false);
  await act(async () => { answer({ skipPermissions: true }); });
  expect(toggle().closest('.invisible')).toBeNull();
  onResume.mockClear();
  fireEvent.click(await screen.findByRole('button', { name: 'Resume (dangerous)' }));
  await waitFor(() => expect(onResume).toHaveBeenCalled());
  expect([onResume.mock.calls[0][4], takeSkipChoice('saved-id')]).toEqual([true, false]);
  fireEvent.click(toggle());
  onResume.mockClear();
  fireEvent.click(await screen.findByRole('button', { name: 'Resume session' }));
  await waitFor(() => expect(onResume).toHaveBeenCalled());
  expect([onResume.mock.calls[0][4], takeSkipChoice('saved-id')]).toEqual([false, true]);
});

it('with the Settings unlock off, a chat that had Skip permissions reopens without it and no switch is shown', async () => {
  const resumeMode = vi.fn(async () => ({ skipPermissions: true }));
  (window as any).claude = { providers: { list: async () => [], catalog: async () => [] }, models: { onDownloadProgress: () => () => {} }, session: { resumeMode } };
  const row = { sessionId: 'locked-id', name: 'N', projectSlug: 'p', projectPath: '/p', provider: 'claude', lastModified: 1 } as PastSession;
  const onResume = vi.fn().mockResolvedValue(true);
  function Form() {
    const options = useResumeOptions('sonnet', false);
    return <ResumeOptionsForm session={row} options={options} onResume={() => { void options.resume(row, onResume); }} />;
  }
  render(<Form />);
  expect(screen.queryByRole('switch', { name: 'Skip permissions' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Resume session' }));
  await waitFor(() => expect(onResume).toHaveBeenCalled());
  expect(onResume.mock.calls[0][4]).toBe(false);
  delete (window as any).claude;
});
