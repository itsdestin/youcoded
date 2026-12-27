// @vitest-environment jsdom
// What the Devices page shows when this device lost its key, has no password safe, or is not paired yet.
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { DeviceListBody } from '../src/renderer/components/mesh/DevicesViews';
import DevicesStartFailed from '../src/renderer/components/mesh/DevicesStartFailed';
import { W, repairWords } from '../src/renderer/components/mesh/mesh-words';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('after the key is lost', () => {
  it('offers Pair again even though no devices are known any more', () => {
    const onRepair = vi.fn();
    render(<DeviceListBody devices={[]} inSet={false} now={0} onRemove={() => {}} onRepair={onRepair} />);
    fireEvent.click(screen.getByRole('button', { name: repairWords.pairAgain }));
    expect(onRepair).toHaveBeenCalled();
  });
  it('draws no list at all for a device that was simply never paired', () => {
    const view = render(<DeviceListBody devices={[]} inSet={false} now={0} onRemove={() => {}} />);
    expect(view.container.textContent).toBe('');
  });
});

describe('a computer with no password safe', () => {
  it('names that as the reason, and no other failure does', async () => {
    (window as any).claude = { mesh: { state: async () => ({ on: true, startFailed: true, startFailedReason: 'no-secret-store' }) } };
    render(<DevicesStartFailed startOpen />);
    await waitFor(() => expect(screen.getByText(W.noSafeExplainer)).toBeTruthy());
    expect(screen.queryByText(W.startFailedExplainer)).toBeNull();
  });
});

describe('the super-host that is still fetching', () => {
  const holder = { id: 'aa', name: 'Desktop', platform: 'linux', isThis: false, online: true, superHost: true, lastSeenMs: null } as any;
  it('says it is catching up on its own row, and stops when it is done', () => {
    const view = render(<DeviceListBody devices={[holder]} inSet now={0} onRemove={() => {}} catchingUp />);
    expect(view.container.textContent).toContain(W.catchingUp);
    view.rerender(<DeviceListBody devices={[holder]} inSet now={0} onRemove={() => {}} />);
    expect(view.container.textContent).not.toContain(W.catchingUp);
  });
});
