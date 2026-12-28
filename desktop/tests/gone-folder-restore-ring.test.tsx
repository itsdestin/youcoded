// @vitest-environment jsdom
// Restore on a missing project folder: the ring is there from the tap, while the other devices are still being asked.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent, screen } from '@testing-library/react';
import { GoneFolderRow } from '../src/renderer/components/project-view/GoneFolderRow';
import { resetProjectCopyForTests } from '../src/renderer/state/project-copy';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

const AWAY = { chatId: 'project:tax', name: 'Tax return', devices: [{ name: 'Laptop', online: true }], bytes: 100, available: true };
afterEach(() => { cleanup(); resetProjectCopyForTests(); delete (window as any).claude; });

function setup() {
  let answer: (v: unknown) => void = () => {};
  const mesh = {
    fetchProjectFacts: vi.fn(() => new Promise((res) => { answer = res; })),
    fetchProject: vi.fn(async () => ({ ok: true, job: 'j1' })),
    onFetchProjectEvent: () => () => {}, fetchProjectActive: async () => ({ jobs: [] }),
  };
  (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, mesh, dialog: {} };
  render(<GoneFolderRow away={AWAY as any} path="/tax" onLocated={vi.fn()} onAsk={vi.fn()} />);
  return { mesh, found: () => act(async () => { answer({ ok: true, facts: { chat: 'project:tax', name: 'Tax return', holderName: 'Laptop', needBytes: 100 } }); }) };
}

describe('Restore', () => {
  it('shows the ring on the tap, then downloads', async () => {
    const { mesh, found } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    await found();
    expect(mesh.fetchProject).toHaveBeenCalledWith({ chatId: 'project:tax' });
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  });
  it('Stop before the download starts means it never starts', async () => {
    const { mesh, found } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await found();
    expect(mesh.fetchProject).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled();
  });
});
