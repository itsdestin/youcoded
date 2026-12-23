import type { ItemUpdate } from './update-available';
// Request/response shapes of the skills:*, marketplace:* and theme-marketplace:* channels. ChannelTypes and
// window.claude both read this file, and the compiler checks main/ipc handlers against it.
import type { FeaturedData, PackageInfo } from './types';

/** What installing one skill/plugin reports (main/plugin-installer.ts re-exports it). */
export type InstallResult =
  // `commit`: the upstream sha installed (when the catalog listed one), so Update tells "repo moved" from
  // "version bumped".
  // `keptCopy`: an update found the folder changed (or unknown) and set the old one aside here.
  | { status: 'installed'; type?: 'plugin' | 'prompt'; commit?: string; keptCopy?: string }
  | { status: 'already_installed'; via: string; type?: 'plugin' | 'prompt' }
  | { status: 'failed'; error: string; type?: 'plugin' | 'prompt' }
  | { status: 'installing'; type?: 'plugin' | 'prompt' };

/** A removed plugin/prompt, or the refusal for one the app ships with (`bundled`). */
export type SkillUninstallResult = { type: 'plugin' | 'prompt' } | { ok: false; error: 'bundled'; type: 'plugin' };

export interface SkillUpdateResult { ok: boolean; newVersion?: string; error?: string; keptCopy?: string; needsOk?: ItemUpdate }

export type SkillFeatured = FeaturedData;
export type MarketplacePackages = Record<string, PackageInfo>;

/** `marketplace:read-component`: the file's text, or why it could not be read. */
export type MarketplaceComponentResult =
  | { content: string; source: 'local' | 'remote'; path: string }
  | { error: string };
export type MarketplaceComponentKind = 'skill' | 'command' | 'agent';

/** Theme marketplace answers. */
export type ThemeInstallResult = { status: 'installed' | 'failed'; error?: string };
export type ThemeUninstallResult = { status: 'uninstalled' | 'failed'; error?: string };
export type ThemeUpdateResult = { ok: boolean; newVersion?: string; error?: string; keptCopy?: string; needsOk?: ItemUpdate };
export type ThemePublishResult = { prUrl: string; prNumber: number };
