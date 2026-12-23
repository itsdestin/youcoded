// @vitest-environment jsdom
// Settings → Local models: "Add as endpoint" for Ollama / LM Studio found on this computer.
import '@testing-library/jest-dom/vitest';
import { it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';

vi.mock('../src/renderer/components/EngineCard', () => ({ default: () => null }));
vi.mock('../src/renderer/components/ModelFoldersCard', () => ({ ModelFoldersCard: () => null }));
vi.mock('../src/renderer/components/LocalModelBrowser', () => ({ LocalModelBrowser: () => null }));
const invalidate = vi.fn();
vi.mock('../src/renderer/hooks/use-provider-type', async (load) => ({ ...(await load() as object), invalidateProviderTypeCache: () => invalidate() }));

import { LocalModelsBlock } from '../src/renderer/components/ModelProviderBlocks';

afterEach(() => { cleanup(); delete (window as any).claude; });

it('adding once shows the provider below, without a second click or a reopen', async () => {
  const rows: any[] = [];
  let finish!: () => void;
  const upsert = vi.fn(() => new Promise<string>((resolve) => {
    finish = () => { rows.push({ id: 'o', type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', enabled: true, ready: true, hasKey: false }); resolve('o'); };
  }));
  (window as any).claude = {
    capabilities: {},
    native: { supported: true },
    providers: { list: vi.fn(async () => [...rows]), upsert, test: vi.fn(async () => ({ ok: true, message: 'Connected.' })) },
    // As main answers: added when a saved provider has this address.
    models: { detectEndpoints: vi.fn(async () => [{ kind: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', modelCount: 2, alreadyAdded: rows.length > 0 }]) },
  };
  render(<LocalModelsBlock />);
  fireEvent.click(screen.getByRole('button', { name: 'Detect' }));
  const add = await screen.findByRole('button', { name: 'Add as endpoint' });
  fireEvent.click(add);
  fireEvent.click(add);
  expect(upsert).toHaveBeenCalledTimes(1);
  expect(add).toBeDisabled();
  finish();
  expect(await screen.findByText('Added — manage it below.')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Remove' })).toBeInTheDocument();
  expect(invalidate).toHaveBeenCalled();
  // Removed below: detecting again offers it again.
  rows.length = 0;
  fireEvent.click(screen.getByRole('button', { name: 'Detect' }));
  expect(await screen.findByRole('button', { name: 'Add as endpoint' })).toBeEnabled();
  expect(screen.queryByText('Added — manage it below.')).toBeNull();
});
