// @vitest-environment jsdom
// A narrow screen drops the version pill, except when an update is waiting: that is the notice.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import StatusBar from '../src/renderer/components/StatusBar';

afterEach(cleanup);
beforeEach(() => {
  (window as any).localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  (window as any).claude = { tags: { list: async () => [] }, session: { getMeta: async () => ({}) }, on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} } };
});

const pill = (update_available: boolean) => {
  const statusData = { usage: null, updateStatus: { current: '1.3.0', latest: '1.4.0', update_available, download_url: null }, announcement: null, contextPercent: null, gitBranch: null, sessionStats: null, syncWarnings: [] } as any;
  render(<StatusBar statusData={statusData} provider="claude" sessionId="s1" nativeTotals={null} />, { wrapper: makeStoreWrapper(['s1']).wrapper });
  return screen.getByText(/1\.3\.0|Update/).closest('button')!;
};

describe('the version pill at phone width', () => {
  it('shows when an update is waiting', () => {
    // styling-hook: show or hide on a phone is a class, and jsdom has no layout
    expect(pill(true).className.split(' ')).not.toContain('hidden');
  });
  it('stays off a narrow screen otherwise', () => {
    // styling-hook: show or hide on a phone is a class, and jsdom has no layout
    expect(pill(false).className.split(' ')).toContain('hidden');
  });
});
