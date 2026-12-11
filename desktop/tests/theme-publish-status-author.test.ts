import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { tmp } = vi.hoisted(() => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  return { tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'theme-pub-')) as string };
});
vi.mock('../src/main/theme-watcher', () => ({
  THEMES_DIR: tmp,
  listUserThemes: vi.fn(),
  userThemeManifest: vi.fn(),
}));
const getClient = vi.fn();
vi.mock('../src/main/github-client', () => ({ getGithubClient: () => getClient() }));
vi.mock('../src/main/theme-content-hash', () => ({
  computeThemeContentHash: async () => 'h',
  computeThemeContentHashes: async () => ({ current: 'h', legacy: 'h' }),
  localHashFor: (_r: unknown, h: { legacy: string }) => h.legacy,
}));

import { ThemeMarketplaceProvider } from '../src/main/theme-marketplace-provider';

describe('publish status PR lookup author', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(tmp, 'my-theme'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'my-theme', 'manifest.json'), JSON.stringify({ slug: 'my-theme', author: 'Jane Doe' }));
  });
  afterEach(() => { getClient.mockReset(); });
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); });

  function make() {
    const p: any = new ThemeMarketplaceProvider();
    p.fetchRegistry = async () => ({ themes: [] });
    const findOpenPR = vi.fn().mockResolvedValue(null);
    const findRecentlyMergedPR = vi.fn().mockResolvedValue(null);
    p._prLookup = { findOpenPR, findRecentlyMergedPR };
    return { p, findOpenPR, findRecentlyMergedPR };
  }

  it('searches PRs by GitHub login, not the manifest display author', async () => {
    getClient.mockReturnValue({ fetchAuthedLogin: async () => 'janedoe' });
    const { p, findOpenPR, findRecentlyMergedPR } = make();
    await p.resolvePublishStateForSlug('my-theme');
    expect(findOpenPR).toHaveBeenCalledWith('my-theme', 'janedoe');
    expect(findRecentlyMergedPR).toHaveBeenCalledWith('my-theme', 'janedoe');
  });

  it('falls back to the manifest author when the login is unavailable', async () => {
    getClient.mockReturnValue(null);
    const { p, findOpenPR } = make();
    await p.resolvePublishStateForSlug('my-theme');
    expect(findOpenPR).toHaveBeenCalledWith('my-theme', 'Jane Doe');
  });
});
