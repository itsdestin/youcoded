// "Paste a new key" on a chat's error card must land on the OpenRouter key box (iPhone sweep F-8), and the phone's own
// Settings must open on the provider page when asked (it ignored the request). The card mounts after Settings
// navigates, so the request is remembered briefly and consumed once.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { requestOpenRouterKeyBox, takeOpenRouterKeyRequest, onOpenRouterKeyRequest } from '../src/renderer/openrouter-key-request';

afterEach(() => { vi.useRealTimers(); takeOpenRouterKeyRequest(); });

describe('openrouter key request', () => {
  it('is taken once, by a card that mounts after the request', () => {
    requestOpenRouterKeyBox();
    expect(takeOpenRouterKeyRequest()).toBe(true);
    expect(takeOpenRouterKeyRequest()).toBe(false);
  });
  it('is never taken without a request, and expires', () => {
    vi.useFakeTimers();
    expect(takeOpenRouterKeyRequest()).toBe(false);
    requestOpenRouterKeyBox();
    vi.advanceTimersByTime(20000);
    expect(takeOpenRouterKeyRequest()).toBe(false);
  });
  it('tells a card that is already mounted', () => {
    const l = vi.fn();
    const off = onOpenRouterKeyRequest(l);
    requestOpenRouterKeyBox();
    expect(l).toHaveBeenCalledOnce();
    off();
  });
  it('the phone settings pass the provider request on to Assistant settings', () => {
    const src = readFileSync(join(__dirname, '../src/renderer/components/SettingsPanel.tsx'), 'utf8');
    expect(src).toMatch(/<AssistantSettingsRow platform="android"[^>]*autoOpen=\{providersAutoOpen\}/);
  });
});
