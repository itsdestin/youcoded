// @vitest-environment jsdom
// Card #134: two Settings reads that failed used to be reported as "there are none".
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../src/renderer/components/EngineCard', () => ({ default: () => null }));
vi.mock('../src/renderer/components/ModelFoldersCard', () => ({ ModelFoldersCard: () => null }));
vi.mock('../src/renderer/components/LocalModelBrowser', () => ({ LocalModelBrowser: () => null }));

import LocalModelsSection from '../src/renderer/components/LocalModelsSection';
import { DevicesTab } from '../src/renderer/components/SyncDevicesTab';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Settings says when it could not look', () => {
  it('Other local apps: a failed search is not "none found"', async () => {
    (window as any).claude = {
      native: { supported: true },
      models: { detectEndpoints: vi.fn().mockRejectedValue(new Error('timed out')) },
    };
    render(<LocalModelsSection />);
    fireEvent.click(screen.getByRole('button', { name: 'Detect' }));
    expect(await screen.findByText('Couldn’t look for other model apps.')).toBeInTheDocument();
    expect(screen.queryByText('No other local model apps found running.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('Devices: an unreadable list is not "No devices yet"', () => {
    const retry = vi.fn();
    render(<DevicesTab devices={null} loadFailed onReload={retry} onRename={() => {}} onRemove={async () => null} syncInProgress={false} lastSyncEpoch={null} />);
    expect(screen.getByText('Couldn’t load your devices.')).toBeInTheDocument();
    expect(screen.queryByText(/No devices yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalled();
  });

});
