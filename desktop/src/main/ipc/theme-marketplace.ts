// The theme registry (browse, install, publish). Deliberately open to a phone: every entry takes only a theme
// slug, which the provider checks. refresh-registry and generate-preview stay refused.
import fs from 'fs';
import { IPC } from '../../shared/backend-contract';
import type { ThemeMarketplaceProvider } from '../theme-marketplace-provider';
import { userThemeDir, userThemeManifest, THEMES_DIR } from '../theme-watcher';
import { generateThemePreview } from '../theme-preview-generator';
import path from 'path';
import { defineChannel, type MainChannelDef } from './channel-def';

let provider: ThemeMarketplaceProvider | null = null;

export function bindThemeMarketplace(next: ThemeMarketplaceProvider): void { provider = next; }

function themes(): ThemeMarketplaceProvider {
  if (!provider) throw new Error('The theme marketplace is not ready yet.');
  return provider;
}

export const themeMarketplaceChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.THEME_MARKETPLACE_LIST, kind: 'handle', handler: (filters) => themes().listThemes(filters) }),
  defineChannel({ name: IPC.THEME_MARKETPLACE_DETAIL, kind: 'handle', handler: ({ slug }) => themes().getThemeDetail(slug) }),
  defineChannel({ name: IPC.THEME_MARKETPLACE_INSTALL, kind: 'handle', handler: ({ slug }) => themes().installTheme(slug) }),
  defineChannel({ name: IPC.THEME_MARKETPLACE_UNINSTALL, kind: 'handle', handler: ({ slug }) => themes().uninstallTheme(slug) }),
  defineChannel({ name: IPC.THEME_MARKETPLACE_UPDATE, kind: 'handle', handler: ({ slug, confirmed }) => (confirmed === true ? themes().updateTheme(slug, true) : themes().updateTheme(slug)) }),
  defineChannel({ name: IPC.THEME_MARKETPLACE_PUBLISH, kind: 'handle', handler: ({ slug }) => themes().publishTheme(slug) }),
  // The Publish button's state; without it a phone could send a second pull request.
  defineChannel({ name: IPC.THEME_MARKETPLACE_RESOLVE_PUBLISH_STATE, kind: 'handle', handler: ({ slug }) => themes().resolvePublishStateForSlug(slug) }),
  defineChannel({
    name: IPC.THEME_MARKETPLACE_REFRESH_REGISTRY, kind: 'handle', remoteAllowed: false,
    handler: () => { themes().invalidateRegistryCache(); return themes().listThemes(); },
  }),
  defineChannel({
    name: IPC.THEME_MARKETPLACE_GENERATE_PREVIEW, kind: 'handle', remoteAllowed: false,
    handler: async ({ slug }) => {
      try {
        const manifestPath = path.resolve(userThemeManifest(slug));
        if (!manifestPath.startsWith(THEMES_DIR + path.sep)) throw new Error('Invalid theme slug');
        const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf-8'));
        const previewPath = await generateThemePreview(userThemeDir(slug), manifest);
        // Return null unless the file really landed, or the share sheet shows a broken image.
        const stat = await fs.promises.stat(previewPath).catch(() => null);
        if (!stat || stat.size < 150) {
          console.warn(`[IPC] Preview file missing/tiny after generation: slug=${slug} path=${previewPath} size=${stat?.size ?? 'missing'}`);
          return null;
        }
        return previewPath;
      } catch (err: any) {
        console.warn(`[IPC] Failed to generate theme preview: slug=${slug} err=${err?.message ?? err}`);
        return null;
      }
    },
  }),
];
