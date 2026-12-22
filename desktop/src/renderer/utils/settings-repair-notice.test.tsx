// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { APP_NOTICE_EVENT, type AppNoticeDetail } from './announce';

const remote = vi.hoisted(() => ({ on: false }));
vi.mock('../platform', async (orig) => ({ ...(await orig<typeof import('../platform')>()), isRemoteMode: () => remote.on }));
import SettingsRepairNotice from '../components/SettingsRepairNotice';

let got: AppNoticeDetail[];
const onNotice = (e: Event) => { got.push((e as CustomEvent<AppNoticeDetail>).detail); };
beforeEach(() => { got = []; remote.on = false; window.addEventListener(APP_NOTICE_EVENT, onNotice); });
afterEach(() => { cleanup(); window.removeEventListener(APP_NOTICE_EVENT, onNotice); });

const start = async (waiting: unknown[], showItemInFolder = vi.fn()) => {
  (window as any).claude = { settings: { takeRepairNotice: async () => waiting.shift() ?? null }, shell: { showItemInFolder } };
  await act(async () => { render(<SettingsRepairNotice />); });
};

describe('damaged file notice', () => {
  it('raises one notice per file, each with a button that shows its kept copy', async () => {
    const show = vi.fn();
    await start([{ backupPath: '/h/settings.corrupt' }, { file: 'youcoded-folders.json', copyPath: '/h/folders.damaged' }, { file: 'unheard-of.json', copyPath: '/h/x' }], show);
    expect(got).toHaveLength(3);
    expect(new Set(got.map((n) => n.message)).size).toBe(3);
    expect(got.every((n) => n.untilClosed)).toBe(true);
    got[1].action?.onClick();
    expect(show).toHaveBeenCalledWith('/h/folders.damaged');
  });

  it('asks again when the window comes back, for a file first read later', async () => {
    const waiting: unknown[] = [];
    await start(waiting);
    expect(got).toHaveLength(0);
    waiting.push({ file: 'mcp.json', copyPath: '/h/mcp.damaged' });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(got).toHaveLength(1);
  });

  it('stops asking when the answer is not a notice', async () => {
    const ask = vi.fn(async () => ({}));
    (window as any).claude = { settings: { takeRepairNotice: ask } };
    await act(async () => { render(<SettingsRepairNotice />); });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(got).toHaveLength(0);
  });

  it('leaves the button out on a phone, where the file is not', async () => {
    remote.on = true;
    await start([{ backupPath: '/h/settings.corrupt' }]);
    expect(got).toHaveLength(1);
    expect(got[0].action).toBeUndefined();
  });
});
