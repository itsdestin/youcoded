// Request/response rows of the skills:*, marketplace:*, theme-marketplace:* and first-run:* channels; ChannelTypes extends
// these.
import type { ItemUpdate } from './update-available';
import type { ApiResult } from './account-types';
import type { SkillEntry, SkillFilters, ChipConfig } from './types';
import type {
  InstallResult, SkillUninstallResult, SkillUpdateResult,
  SkillFeatured, MarketplacePackages, MarketplaceComponentResult, MarketplaceComponentKind,
  ThemeInstallResult, ThemeUninstallResult, ThemeUpdateResult, ThemePublishResult,
} from './skills-types';
import type { ThemeMarketplaceFilters, ThemeRegistryEntryWithStatus, PublishState } from './theme-marketplace-types';
import type { FirstRunState, NativeKeyService, SetupDownloadStatus } from './first-run-types';
import type { CuratedModel } from './model-manager-types';

/** `marketplace:thumb` and `:thumb:get`: the caller's vote AND the plugin's new totals. */
export interface MarketplaceThumbs { vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number }

export interface MarketplaceChannelTypes {
  // skills:* — a phone may use all except get-featured and update.
  'skills:list': { request: void; response: SkillEntry[] };
  'skills:list-marketplace': { request: SkillFilters | undefined; response: SkillEntry[] };
  'skills:search': { request: { query: string }; response: SkillEntry[] };
  'skills:install': { request: { id: string; part?: string }; response: InstallResult };
  'skills:uninstall': { request: { id: string }; response: SkillUninstallResult };
  'skills:get-favorites': { request: void; response: string[] };
  'skills:set-favorite': { request: { id: string; favorited: boolean }; response: void };
  'skills:get-chips': { request: void; response: ChipConfig[] };
  'skills:set-chips': { request: { chips: ChipConfig[] }; response: void };
  'skills:publish': { request: { id: string }; response: { prUrl: string } };
  'skills:get-curated-defaults': { request: void; response: string[] };
  'skills:get-featured': { request: void; response: SkillFeatured };
  'skills:updates': { request: void; response: { updates: ItemUpdate[] } };
  'skills:create-own': { request: { id: string; name: string }; response: { ok: boolean; id?: string; error?: string } };
  'skills:get-lists': { request: void; response: Record<string, string[]> };
  'skills:set-list': { request: { name: string; ids: string[] | null }; response: Record<string, string[]> };
  'skills:update': { request: { id: string; confirmed?: boolean }; response: SkillUpdateResult };
  // marketplace:* — packages, the file viewer and the signed-in writes.
  'marketplace:get-packages': { request: void; response: MarketplacePackages };
  'marketplace:read-component': { request: { pluginId: string; kind: MarketplaceComponentKind; name: string }; response: MarketplaceComponentResult };
  'marketplace:install': { request: { pluginId: string }; response: ApiResult<void> };
  'marketplace:thumb': { request: { plugin_id: string; value: 'up' | 'down' | null }; response: ApiResult<MarketplaceThumbs> };
  'marketplace:thumb:get': { request: { plugin_id: string }; response: ApiResult<MarketplaceThumbs> };
  'marketplace:comment': { request: { plugin_id: string; text: string }; response: ApiResult<{ id: string; hidden: boolean }> };
  'marketplace:theme:like': { request: { themeId: string }; response: ApiResult<{ liked: boolean }> };
  'marketplace:report-item': { request: { item_kind: 'plugin' | 'theme'; item_id: string; reason?: string }; response: ApiResult<void> };
  // theme-marketplace:* — the theme registry. A phone is refused all of these.
  'theme-marketplace:list': { request: ThemeMarketplaceFilters | undefined; response: ThemeRegistryEntryWithStatus[] };
  'theme-marketplace:detail': { request: { slug: string }; response: ThemeRegistryEntryWithStatus | null };
  'theme-marketplace:install': { request: { slug: string }; response: ThemeInstallResult };
  'theme-marketplace:uninstall': { request: { slug: string }; response: ThemeUninstallResult };
  'theme-marketplace:update': { request: { slug: string; confirmed?: boolean }; response: ThemeUpdateResult };
  'theme-marketplace:publish': { request: { slug: string }; response: ThemePublishResult };
  'theme-marketplace:generate-preview': { request: { slug: string }; response: string | null };
  'theme-marketplace:resolve-publish-state': { request: { slug: string }; response: PublishState };
  'theme-marketplace:refresh-registry': { request: void; response: ThemeRegistryEntryWithStatus[] };
  // first-run:* — computer only. first-run:state is also the name of the push of state changes (sent from main.ts).
  'first-run:state': { request: void; response: FirstRunState | { currentStep: 'COMPLETE' } };
  'first-run:retry': { request: void; response: void };
  'first-run:start-auth': { request: { mode: FirstRunState['authMode'] }; response: void };
  'first-run:submit-api-key': { request: { key: string; service?: NativeKeyService }; response: void };
  'first-run:cancel-auth': { request: void; response: void };
  'first-run:skip': { request: void; response: void };
  'first-run:continue-without-git': { request: void; response: void };
  'first-run:local-setup': { request: void; response: { suggested: CuratedModel | null } | null };
  'first-run:connect-local-app': { request: { baseUrl: string; name: string }; response: { ok: boolean; message?: string } };
  'first-run:local-download': { request: void; response: SetupDownloadStatus | null };
  'first-run:resume-local-download': { request: void; response: void };
}

type C = MarketplaceChannelTypes;

// window.claude members for these families. Every marketplace call is refused on a phone; a phone
// answers all of firstRun locally.
export interface SkillsBridge {
  list: () => Promise<C['skills:list']['response']>;
  listMarketplace: (filters?: import('./types').SkillFilters) => Promise<C['skills:list-marketplace']['response']>;
  search: (query: string) => Promise<C['skills:search']['response']>;
  install: (id: string, part?: string) => Promise<C['skills:install']['response']>;
  createOwn: (id: string, name: string) => Promise<C['skills:create-own']['response']>;
  uninstall: (id: string) => Promise<C['skills:uninstall']['response']>;
  getFavorites: () => Promise<string[]>;
  setFavorite: (id: string, favorited: boolean) => Promise<void>;
  getChips: () => Promise<import('./types').ChipConfig[]>;
  setChips: (chips: import('./types').ChipConfig[]) => Promise<void>;
  publish: (id: string) => Promise<{ prUrl: string }>;
  getCuratedDefaults: () => Promise<string[]>;
  getFeatured: () => Promise<C['skills:get-featured']['response']>;
  updates: () => Promise<C['skills:updates']['response']>;
  getLists: () => Promise<C['skills:get-lists']['response']>;
  setList: (name: string, ids: string[] | null) => Promise<C['skills:set-list']['response']>;
  update: (id: string, confirmed?: boolean) => Promise<C['skills:update']['response']>;
}

export interface MarketplaceBridge {
  getPackages: () => Promise<C['marketplace:get-packages']['response']>;
  readComponent: (args: C['marketplace:read-component']['request']) => Promise<C['marketplace:read-component']['response']>;
}

export interface FirstRunBridge {
  getState: () => Promise<C['first-run:state']['response']>;
  retry: () => Promise<void>;
  startAuth: (mode: FirstRunState['authMode']) => Promise<void>;
  submitApiKey: (key: string, service?: string) => Promise<void>;
  cancelAuth: () => Promise<void>;
  skip: () => Promise<void>;
  continueWithoutGit: () => Promise<void>;
  localSetup: () => Promise<C['first-run:local-setup']['response']>;
  connectLocalApp: (baseUrl: string, name: string) => Promise<C['first-run:connect-local-app']['response']>;
  localDownload: () => Promise<C['first-run:local-download']['response']>;
  resumeLocalDownload: () => Promise<void>;
  onStateChanged: (cb: (state: any) => void) => any;
}

