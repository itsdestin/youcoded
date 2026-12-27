// What Google Play forbids, pinned: the phone never downloads a program to run, and a copy Play installed neither
// updates itself nor links to donations.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { canAddPrograms, isPlayStoreCopy, PHONE_PROGRAMS_MESSAGE } from '../src/main/headless/host-bridge';
import { installClaude, installGhUserLocal, installGit, installNode } from '../src/main/prerequisite-installer';
import { EngineAcquisition } from '../src/main/engine/engine-acquisition';
import { isPlayStoreApp } from '../src/renderer/android-page';
import { ANDROID_PAGE_ORIGIN } from '../src/shared/android-page-origin';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the Android phone adds no programs', () => {
  it('may on a computer and in the iPhone\'s own route, never on Android', () => {
    expect(canAddPrograms()).toBe(true);
    vi.stubEnv('YOUCODED_HOST_OS', 'ios');
    expect(canAddPrograms()).toBe(true);
    vi.stubEnv('YOUCODED_HOST_OS', 'android');
    expect(canAddPrograms()).toBe(false);
  });

  it('every installer refuses before it downloads anything', async () => {
    vi.stubEnv('YOUCODED_HOST_OS', 'android');
    for (const install of [installNode, installGit, installGhUserLocal, installClaude]) {
      expect(await install()).toEqual({ success: false, error: PHONE_PROGRAMS_MESSAGE });
    }
    await expect(EngineAcquisition.prototype.install.call({} as EngineAcquisition, {} as never, () => {})).rejects.toThrow(PHONE_PROGRAMS_MESSAGE);
  });
});

describe('a copy Google Play installed', () => {
  it('is known to the backend from the app, and to the page from its address', () => {
    expect(isPlayStoreCopy()).toBe(false);
    vi.stubEnv('YOUCODED_STORE', 'play');
    expect(isPlayStoreCopy()).toBe(true);
    const at = (origin: string, search: string) => vi.stubGlobal('location', { origin, protocol: 'https:', search });
    at(ANDROID_PAGE_ORIGIN, '?bridgePort=9901&store=play');
    expect(isPlayStoreApp()).toBe(true);
    at(ANDROID_PAGE_ORIGIN, '?bridgePort=9901');
    expect(isPlayStoreApp()).toBe(false);
    at('https://example.com', '?store=play');
    expect(isPlayStoreApp()).toBe(false);
  });
});
