// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import RemoteUnsupportedNotice from './RemoteUnsupportedNotice';
import FloatingNotices from './FloatingNotices';
import { resetFloatingNotices } from '../state/floating-notices';
import {
  REMOTE_UNSUPPORTED_EVENT, remoteFeatureName, remoteUnsupportedMessage,
} from '../remote-unsupported';

function announce(channel: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent(REMOTE_UNSUPPORTED_EVENT, {
      detail: { channel, feature: remoteFeatureName(channel), message: remoteUnsupportedMessage(channel) },
    }));
  });
}

describe('remoteFeatureName', () => {
  it('maps a namespace to plain language', () => {
    expect(remoteFeatureName('social:list-friends')).toBe('Friends and challenges');
    expect(remoteFeatureName('artifacts:get')).toBe('Project files');
  });

  // A naive map could match 'theme:' for 'theme-marketplace:list' if the separator were dropped.
  it('prefers the longer namespace when two could match', () => {
    expect(remoteFeatureName('theme-marketplace:list')).toBe('Theme browsing');
    expect(remoteFeatureName('theme:list')).toBe('Theme editing');
  });

  // Deleting one of these rows is silent: the notice falls back to the raw channel name
  // ("provider:list isn't available via remote access yet" on a phone).
  it('names the local-engine and provider channels', () => {
    expect(remoteFeatureName('models:settings')).toBe('The local model manager');
    expect(remoteFeatureName('engine:prereqs')).toBe('The local engine');
    expect(remoteFeatureName('provider:list')).toBe('The model providers list');
    expect(remoteFeatureName('native:send')).toBe('The built-in assistant');
    // …and each reads as a sentence, which a plural noun would not.
    const sentence = remoteUnsupportedMessage('provider:list');
    expect(sentence).toContain('The model providers list');
    expect(sentence).not.toContain('provider:list');
  });

  it('falls back to the raw channel so the message is still specific', () => {
    expect(remoteFeatureName('wibble:frob')).toBe('wibble:frob');
  });

  it('phrases the message the way Destin asked for', () => {
    expect(remoteUnsupportedMessage('social:list-friends')).toContain('Friends and challenges');
  });

  // A phone doing no remote access must not be told "via remote access".
  it('says "on the phone" when the phone itself refused', () => {
    const onPhone = remoteUnsupportedMessage('syncspaces:enable', 'phone');
    const overRemote = remoteUnsupportedMessage('syncspaces:enable', 'remote');
    expect(onPhone).toContain('Syncing across your devices');
    expect(onPhone).toMatch(/phone/i);
    expect(onPhone).not.toMatch(/remote/i); // a phone doing no remote access is not told "via remote access"
    expect(overRemote).toMatch(/remote/i);
  });

  // Both families are asked for automatically (Settings, Project View, launch);
  // an unnamed one would put a raw channel id in front of a phone user.
  it('names the sync-spaces and transcript families', () => {
    expect(remoteFeatureName('syncspaces:status')).toBe('Syncing across your devices');
    expect(remoteFeatureName('transcript:page')).toBe('Older messages');
  });
});

describe('RemoteUnsupportedNotice', () => {
  // Now a short floating notice through announce() (deck R-remote); drawn by <FloatingNotices>.
  const mount = () => render(<><RemoteUnsupportedNotice /><FloatingNotices /></>);
  const settle = () => act(() => { vi.advanceTimersByTime(300); });
  beforeEach(() => { cleanup(); vi.useFakeTimers(); resetFloatingNotices(); });
  afterEach(() => { vi.useRealTimers(); resetFloatingNotices(); });

  it('shows nothing until something is unsupported', () => {
    mount();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says the feature only works on the computer running YouCoded', () => {
    mount();
    announce('social:list-friends'); settle();
    expect(screen.getByRole('status').textContent).toContain('Friends and challenges');
  });

  it('the verb agrees with the name: "Skills only work", "Theme editing only works"', () => {
    mount();
    announce('skills:list'); settle();
    expect(screen.getByRole('status').textContent).toContain('Skills only work');
    cleanup(); resetFloatingNotices();
    mount();
    announce('theme:list'); settle();
    expect(screen.getByRole('status').textContent).toContain('Theme editing only works');
  });

  it('several features at once become one sentence', () => {
    mount();
    announce('artifacts:get'); announce('skills:list'); announce('theme:list'); settle();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toContain('Skills and Theme editing');
  });

  it('goes away by itself and is never a notice that stays until closed', () => {
    mount();
    announce('artifacts:get'); settle();
    expect(screen.queryByRole('status')).toBeTruthy();
    expect(screen.queryByText('Dismiss')).toBeNull();
    act(() => { vi.advanceTimersByTime(6100); });
    expect(screen.queryByRole('status')).toBeNull();
  });
});
