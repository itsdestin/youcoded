// @vitest-environment jsdom
// Settings' Remote access entry is replaced by Devices when the Mesh is on (DECISIONS §3: never show both), and untouched when it is off.
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { HideWhenDevicesOn, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';

let state: { on: boolean; startFailed?: boolean } = { on: false };
beforeEach(() => { forgetMeshAnswer(); (window as unknown as { claude: unknown }).claude = { mesh: { state: async () => state } }; });
afterEach(() => { cleanup(); delete (window as unknown as { claude?: unknown }).claude; });

const entry = (remoteEnabled: boolean | null = false) => render(<HideWhenDevicesOn remoteEnabled={remoteEnabled}><div>Remote access entry</div></HideWhenDevicesOn>);

describe('the Remote access entry in Settings', () => {
  it('goes away once Devices is on', async () => {
    state = { on: true };
    entry();
    await waitFor(() => expect(screen.queryByText('Remote access entry')).toBeNull());
  });
  it('stays exactly as today while the Mesh is off', async () => {
    state = { on: false };
    entry();
    // WHY waitFor: the entry only draws once the answer is in, so it is waited for, not slept for
    await waitFor(() => expect(screen.getByText('Remote access entry')).toBeTruthy());
  });
  it('draws nothing while the answer is still on its way, then shows when it says off (no flash)', async () => {
    let answer!: (v: { on: boolean }) => void;
    (window as unknown as { claude: unknown }).claude = { mesh: { state: () => new Promise((r) => { answer = r as typeof answer; }) } };
    entry();
    expect(screen.queryByText('Remote access entry')).toBeNull();
    answer({ on: false });
    await waitFor(() => expect(screen.getByText('Remote access entry')).toBeTruthy());
  });
  it('shows at once with no bridge, before any wait', () => {
    delete (window as unknown as { claude: { mesh?: unknown } }).claude.mesh;
    entry();
    expect(screen.getByText('Remote access entry')).toBeTruthy();
  });
  it('stays when Devices is on but remote access is already switched on (so it can still be turned off)', async () => {
    state = { on: true };
    entry(true);
    // WHY waitFor: the entry only draws once the answer is in, so it is waited for, not slept for
    await waitFor(() => expect(screen.getByText('Remote access entry')).toBeTruthy());
  });
  it('stays hidden with Devices on while the remote setting is still being read (no flash)', async () => {
    state = { on: true };
    entry(null);
    await new Promise((r) => setTimeout(r, 30)); // settle: the answer is in
    expect(screen.queryByText('Remote access entry')).toBeNull();
  });
  it('stays when the Mesh is on but could not start (Devices then only shows its own problem row)', async () => {
    state = { on: true, startFailed: true };
    entry();
    // WHY waitFor: the entry only draws once the answer is in, so it is waited for, not slept for
    await waitFor(() => expect(screen.getByText('Remote access entry')).toBeTruthy());
  });
  it('stays when this device has no Mesh bridge at all', async () => {
    delete (window as unknown as { claude: { mesh?: unknown } }).claude.mesh;
    entry();
    // WHY waitFor: the entry only draws once the answer is in, so it is waited for, not slept for
    await waitFor(() => expect(screen.getByText('Remote access entry')).toBeTruthy());
  });
  it('is the thing that wraps the real Remote access button in Settings', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/renderer/components/SettingsPanel.tsx'), 'utf8');
    expect(src).toMatch(/<HideWhenDevicesOn remoteEnabled=\{[^}]*\}>\s*<RemoteButton\b/);
  });
});
