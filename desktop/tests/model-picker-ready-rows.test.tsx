// @vitest-environment jsdom
// The closed default view must never be a wall of rows nobody can press while working models exist.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

function bridge(providers: unknown[], catalog: unknown[]) {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    providers: { list: vi.fn().mockResolvedValue(providers), catalog: vi.fn().mockResolvedValue(catalog) },
    models: { onDownloadProgress: () => () => {} },
  };
}
const open = async () => { fireEvent.click(await screen.findByRole('button', { name: /^Model:/ })); };

describe('ModelPicker default view', () => {
  it.each(['~deepseek/deepseek-pro-latest', 'vendor/unrecommended'])('lists the ready providers’ models when no default row can be used (%s)', async (keyless) => {
    bridge(
      [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: false },
        { id: 'mine', type: 'openai-compatible', label: 'Test Cloud', ready: true }],
      [{ id: keyless, providerId: 'openrouter', label: 'Needs a key' },
        { id: 'fake-model', providerId: 'mine', label: 'fake-model' }],
    );
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} />);
    await open();
    expect(await screen.findByRole('button', { name: /^fake-model/ })).toBeEnabled();
  });

  it('a choice with no model id reads as nothing chosen, never a blank field', async () => {
    bridge([{ id: 'local', type: 'local-engine', label: 'Local models', ready: true }], []);
    render(<ModelPicker value={{ runtime: 'native', providerId: 'local', modelId: '' }} onSelect={() => {}} />);
    expect(await screen.findByRole('button', { name: /^Model:/ })).toHaveTextContent('Choose a model…');
  });

  it('with nothing set up, offers the free local choice as well', async () => {
    bridge([], []);
    const onManageModels = vi.fn();
    render(<ModelPicker value={null} onSelect={() => {}} includeClaude={false} onManageModels={onManageModels} />);
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Free, on this computer' }));
    expect(onManageModels).toHaveBeenCalledWith('local');
  });
});
