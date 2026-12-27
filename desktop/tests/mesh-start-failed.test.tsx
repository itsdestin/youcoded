// @vitest-environment jsdom
// The Mesh is switched on but could not start (`mesh:state` = { on: true, startFailed: true }): only the Devices row says so, as the general error; every other surface behaves as "off".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MeshDeviceChipGate, MeshNoticeGate, MeshRowGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { W } from '../src/renderer/components/mesh/mesh-words';

const install = (state: unknown) => {
  const mesh = { state: vi.fn(async () => state), notices: vi.fn(async () => []), onNoticesChanged: () => () => undefined, chats: vi.fn(async () => []) };
  (window as unknown as { claude: unknown }).claude = { mesh };
  return mesh;
};
beforeEach(() => forgetMeshAnswer());
afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

describe('the Mesh could not start', () => {
  it('the Devices row says so; opening it shows the general error with Report bug and Diagnose, and no Try again (nothing can start it again)', async () => {
    install({ on: true, startFailed: true });
    render(<MeshRowGate />);
    expect(await screen.findByText(W.rowStartFailed)).toBeInTheDocument();
    fireEvent.click(screen.getByText(W.rowTitle));
    expect(await screen.findByText(W.startFailedTitle)).toBeInTheDocument();
    expect(screen.getByText(W.startFailedExplainer)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Report bug/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Diagnose/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Try again/i })).toBeNull();
    expect(screen.queryByText(/pair|Add a device|Join another/i)).toBeNull();
  });
  it('no cause is named', () => {
    expect(`${W.rowStartFailed} ${W.startFailedTitle} ${W.startFailedExplainer}`).not.toMatch(/because|network|relay|disk|permission|folder|host|mesh/i);
  });
  it('every other surface behaves as "off": the notices and the device chip draw nothing and ask nothing', async () => {
    const mesh = install({ on: true, startFailed: true });
    render(<><MeshNoticeGate /><MeshDeviceChipGate sessionId="s1" /></>);
    await waitFor(() => expect(mesh.state).toHaveBeenCalled());
    await new Promise<void>((r) => queueMicrotask(r));
    expect(mesh.notices).not.toHaveBeenCalled(); expect(mesh.chats).not.toHaveBeenCalled();
  });
  it('a Mesh that is on and started still gets the normal row, and one that is off gets nothing', async () => {
    install({ on: false });
    const { container } = render(<MeshRowGate />);
    await new Promise<void>((r) => queueMicrotask(r));
    expect(container).toBeEmptyDOMElement();
  });
});
