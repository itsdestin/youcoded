// @vitest-environment jsdom
// An empty device asks "any past chats?" again when the Mesh says chats changed (a chat arriving from another device), and only while it is empty.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { useAskAgainOnMeshChange } from '../src/renderer/hooks/useAskAgainOnMeshChange';

let poke: (() => void) | null = null; let unsub = vi.fn();
const install = (): void => { (window as any).claude = { mesh: { onNoticesChanged: (cb: () => void) => { poke = cb; return () => { poke = null; unsub(); }; } } }; };
afterEach(() => { cleanup(); delete (window as any).claude; poke = null; unsub = vi.fn(); });
function Probe({ active, ask }: { active: boolean; ask: () => void }) { useAskAgainOnMeshChange(active, ask); return null; }

describe('the empty screen asking again when chats arrive', () => {
  it('asks again each time the Mesh reports a change while the device is empty', () => {
    install(); const ask = vi.fn();
    render(<Probe active ask={ask} />);
    poke!(); poke!();
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it('listens to nothing once the device has chats to resume or a session open', () => {
    install(); const ask = vi.fn();
    const { rerender } = render(<Probe active ask={ask} />);
    rerender(<Probe active={false} ask={ask} />);
    expect(poke).toBeNull(); expect(unsub).toHaveBeenCalled();
  });
  it('does nothing and fails nowhere with no Mesh bridge', () => {
    (window as any).claude = {};
    expect(() => render(<Probe active ask={vi.fn()} />)).not.toThrow();
  });
  it('is what the app screen uses for the empty state', async () => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const app = fs.readFileSync(path.join(__dirname, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toMatch(/useAskAgainOnMeshChange\(sessions\.length === 0 && hasResumable !== true, \(\) => setResumeProbe/);
  });
});
