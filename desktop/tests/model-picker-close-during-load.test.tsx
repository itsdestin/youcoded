// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent, screen } from '@testing-library/react';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

// Closing the panel while a load is still in flight used to drop the answer and never ask again.
describe('ModelPicker — closing while a load is in flight', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('asks again after the close, so the list still arrives', async () => {
    const list = vi.fn()
      .mockImplementationOnce(() => new Promise(() => {})) // first fetch never answers in time
      .mockImplementationOnce(() => new Promise(() => {})) // second (opened) too
      .mockResolvedValue([]);
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      providers: { list, catalog: vi.fn().mockResolvedValue([]) },
      models: { onDownloadProgress: () => () => {} },
    };
    const props = { value: null, onSelect: () => {}, includeClaude: false } as any;
    render(<ModelPicker {...props} />);
    const pill = await screen.findByRole('button', { name: 'Model' });
    fireEvent.click(pill); // open: cancels fetch A, starts B
    fireEvent.click(pill); // close before B answers
    await act(async () => { await Promise.resolve(); });
    expect(list).toHaveBeenCalledTimes(3);
  });
});
