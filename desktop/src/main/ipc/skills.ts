// Browsing, installing and organising skills, one body for both doors. The provider and session manager arrive
// through bindSkillsDeps.
import { shell } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { isBundledPlugin } from '../../shared/bundled-plugins';
import type { LocalSkillProvider } from '../skill-provider';
import type { ItemUpdate } from '../../shared/update-available';
import type { SessionManager } from '../session-manager';
import { defineChannel, type MainChannelDef } from './channel-def';

interface SkillsDeps {
  skillProvider: LocalSkillProvider;
  sessionManager: Pick<SessionManager, 'broadcastReloadPlugins'>;
  themeUpdates?: () => Promise<ItemUpdate[]>;
}
let deps: SkillsDeps | null = null;

/** Called once by registerIpcHandlers with the provider and session manager it was given. */
export function bindSkillsDeps(next: SkillsDeps): void { deps = next; }

/** The bound provider (also read by main/ipc/marketplace.ts). */
export function skillsDeps(): SkillsDeps {
  if (!deps) throw new Error('Skills are not ready yet.');
  return deps;
}

export const skillsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.SKILLS_LIST, kind: 'handle', handler: () => skillsDeps().skillProvider.getInstalled() }),
  defineChannel({ name: IPC.SKILLS_LIST_MARKETPLACE, kind: 'handle', handler: (filters) => skillsDeps().skillProvider.listMarketplace(filters) }),
  defineChannel({ name: IPC.SKILLS_SEARCH, kind: 'handle', handler: ({ query }) => skillsDeps().skillProvider.search(query) }),
  defineChannel({
    name: IPC.SKILLS_INSTALL, kind: 'handle',
    handler: async ({ id, part }, ctx) => {
      const { skillProvider, sessionManager } = skillsDeps();
      const install = () => (part ? skillProvider.install(id, part) : skillProvider.install(id));
      // A phone's press does not open a password window on the computer: nobody may be there to see it.
      const result = ctx.door === 'remote' ? await install() : await skillProvider.gettingGitIfMissing(install);
      // So Claude Code discovers the new plugin.
      if (result.status === 'installed' && result.type === 'plugin') sessionManager.broadcastReloadPlugins();
      return result;
    },
  }),
  defineChannel({
    name: IPC.SKILLS_CREATE_OWN, kind: 'handle',
    handler: async ({ id, name }) => {
      const { skillProvider, sessionManager } = skillsDeps();
      const result = await skillProvider.createOwn(id, name);
      if (result.ok) sessionManager.broadcastReloadPlugins();
      return result;
    },
  }),
  defineChannel({
    name: IPC.SKILLS_UNINSTALL, kind: 'handle',
    handler: async ({ id }) => {
      // The UI disables this for bundled plugins; refuse here too.
      const refusal = { ok: false, error: 'bundled', type: 'plugin' } as const;
      if (isBundledPlugin(id)) return refusal;
      const { skillProvider, sessionManager } = skillsDeps();
      // A skill id ("plugin:skill") removes its parent plugin, so judge the resolved plugin too.
      const owner = await skillProvider.resolveUninstallTarget(id);
      if (owner && isBundledPlugin(owner)) return refusal;
      const result = await skillProvider.uninstall(id, (folder) => shell.trashItem(folder));
      if (result.failed) {
        // Half-removed: Claude Code already let go of it, so reload anyway.
        if (result.reload) sessionManager.broadcastReloadPlugins();
        return { ok: false, error: result.failed, type: result.type };
      }
      if (result.type === 'plugin') sessionManager.broadcastReloadPlugins();
      return result;
    },
  }),
  defineChannel({ name: IPC.SKILLS_GET_LISTS, kind: 'handle', handler: () => skillsDeps().skillProvider.getLists() }),
  defineChannel({ name: IPC.SKILLS_SET_LIST, kind: 'handle', handler: ({ name, ids }) => skillsDeps().skillProvider.setList(name, ids) }),
  defineChannel({ name: IPC.SKILLS_GET_FAVORITES, kind: 'handle', handler: () => skillsDeps().skillProvider.getFavorites() }),
  defineChannel({ name: IPC.SKILLS_SET_FAVORITE, kind: 'handle', handler: ({ id, favorited }) => skillsDeps().skillProvider.setFavorite(id, favorited) }),
  defineChannel({ name: IPC.SKILLS_GET_CHIPS, kind: 'handle', handler: () => skillsDeps().skillProvider.getChips() }),
  defineChannel({ name: IPC.SKILLS_SET_CHIPS, kind: 'handle', handler: ({ chips }) => skillsDeps().skillProvider.setChips(chips) }),
  defineChannel({ name: IPC.SKILLS_PUBLISH, kind: 'handle', handler: ({ id }) => skillsDeps().skillProvider.publish(id) }),
  defineChannel({ name: IPC.SKILLS_GET_CURATED_DEFAULTS, kind: 'handle', handler: () => skillsDeps().skillProvider.getCuratedDefaults() }),
  defineChannel({ name: IPC.SKILLS_GET_FEATURED, kind: 'handle', handler: () => skillsDeps().skillProvider.getFeatured() }),
  defineChannel({
    name: IPC.SKILLS_UPDATES, kind: 'handle',
    handler: async () => {
      const { skillProvider, themeUpdates } = skillsDeps();
      // An unreadable theme list must not hide the plugin updates.
      // benign: the theme list being unreadable only leaves themes out of the count
      const themes = await themeUpdates?.().catch(() => []) ?? [];
      return { updates: [...await skillProvider.listUpdates(), ...themes] };
    },
  }),
  // Open to a phone on purpose: it takes only a skill id, looked up on the computer.
  defineChannel({
    name: IPC.SKILLS_UPDATE, kind: 'handle',
    handler: async ({ id, confirmed }, ctx) => {
      const { skillProvider, sessionManager } = skillsDeps();
      const update = () => (confirmed === true ? skillProvider.update(id, true) : skillProvider.update(id));
      const result = ctx.door === 'remote' ? await update() : await skillProvider.gettingGitIfMissing(update);
      if (result.ok) sessionManager.broadcastReloadPlugins();
      return result;
    },
  }),
];
