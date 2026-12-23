// @vitest-environment jsdom
// Escape inside a popup cancels the small thing open in it (a rename, a confirm box, a note), not the whole
// popup: the app's one Escape listener takes the key first, so each must register with it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import { DevicesTab } from '../src/renderer/components/SyncDevicesTab';
import PermissionsSection from '../src/renderer/components/PermissionsSection';
import { SessionHeaderCard } from '../src/renderer/components/tags/SessionDetails';

afterEach(cleanup);

const closePopup = vi.fn();
beforeEach(() => closePopup.mockClear());
function Popup({ children }: { children: React.ReactNode }) {
  useEscClose(true, closePopup);
  return <>{children}</>;
}
const inPopup = (node: React.ReactNode) => render(<EscCloseProvider><Popup>{node}</Popup></EscCloseProvider>);
const escape = (on: Element = document.body) => fireEvent.keyDown(on, { key: 'Escape' });

const device = { schemaVersion: 1, id: 'd1', name: 'Old laptop', platform: 'linux', lastSeen: 1, updatedAt: 1, self: false };

describe('Escape inside a popup', () => {
  it('drops a device rename without saving it, then closes the popup on the next press', () => {
    const onRename = vi.fn();
    inPopup(<DevicesTab devices={[device]} onRename={onRename} onRemove={vi.fn()} syncInProgress={false} lastSyncEpoch={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Old laptop' }));
    const input = screen.getByLabelText('Rename Old laptop');
    fireEvent.change(input, { target: { value: 'Half typed' } });
    escape(input);
    fireEvent.blur(input); // Chromium blurs a focused field as it is removed
    expect(screen.queryByLabelText('Rename Old laptop')).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
    expect(closePopup).not.toHaveBeenCalled();
    escape();
    expect(closePopup).toHaveBeenCalledTimes(1);
  });

  it('cancels the device Remove question', () => {
    inPopup(<DevicesTab devices={[device]} onRename={vi.fn()} onRemove={vi.fn()} syncInProgress={false} lastSyncEpoch={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Old laptop' }));
    escape();
    expect(screen.queryByRole('button', { name: 'Confirm removing Old laptop' })).toBeNull();
    expect(closePopup).not.toHaveBeenCalled();
  });

  it('cancels both Revoke questions in Permissions', async () => {
    (window as any).claude = { permissions: {
      list: vi.fn(async () => [{ slug: '-a', cwd: '/home/d/alpha', rules: [
        { tool: 'Bash', pattern: 'one', action: 'allow' }, { tool: 'Bash', pattern: 'two', action: 'allow' },
      ] }]),
      remove: vi.fn(), removeProject: vi.fn(),
    } };
    inPopup(<PermissionsSection />);
    fireEvent.click(await screen.findByRole('button', { name: /alpha/i }));
    fireEvent.click(screen.getAllByRole('button', { name: /^Revoke permission:/ })[0]);
    escape();
    expect(screen.queryByRole('button', { name: /^Keep permission:/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Revoke all 2/ }));
    escape();
    expect(screen.queryByRole('button', { name: /^Keep everything approved/ })).toBeNull();
    expect(closePopup).not.toHaveBeenCalled();
  });

  it('drops a half-typed session note', () => {
    const onNote = vi.fn();
    inPopup(<SessionHeaderCard note="Keep" onNote={onNote} />);
    fireEvent.click(screen.getByRole('button', { name: /Keep/ }));
    const box = screen.getByLabelText('Note');
    fireEvent.change(box, { target: { value: 'Half typed' } });
    escape(box);
    fireEvent.blur(box);
    expect(screen.queryByLabelText('Note')).toBeNull();
    expect(onNote).not.toHaveBeenCalled();
    expect(closePopup).not.toHaveBeenCalled();
  });
});
