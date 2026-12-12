// Pins which marketplace values the installer treats as YouCoded's own repo.
// WHY: the retirement of the archived youcoded-core plugin drops the legacy
// 'youcoded-core' marketplace value; normal entries ('youcoded', upstream
// 'anthropic', or unset) must resolve exactly as before. getCacheRepoName,
// getMarketplaceRepo and isOwnMarketplace share one rule, and the exported
// marketplaceCacheDir exposes the cache-repo half of it.
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { marketplaceCacheDir } from '../src/main/plugin-installer';

const repoOf = (mp: string | undefined) => path.basename(path.dirname(marketplaceCacheDir(mp, 'x')));

describe('own-marketplace resolution', () => {
  it('youcoded entries use the wecoded-marketplace cache', () => {
    expect(repoOf('youcoded')).toBe('wecoded-marketplace');
  });
  it('the retired youcoded-core value is no longer special-cased', () => {
    expect(repoOf('youcoded-core')).toBe('claude-plugins-official');
  });
  it('upstream and unset entries use the Anthropic cache', () => {
    expect(repoOf('anthropic')).toBe('claude-plugins-official');
    expect(repoOf(undefined)).toBe('claude-plugins-official');
  });
});
