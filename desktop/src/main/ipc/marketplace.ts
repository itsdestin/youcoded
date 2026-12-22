// marketplace.ts — the marketplace's packages, file viewer and its signed-in
// write endpoints (install report, votes, comments, item reports), one body for both doors.
//
// Open to a phone by the owner's choice, including votes and comments made AS THE OWNER (this computer's
// sign-in). Refused to a phone: the file viewer. Widening access is the owner's decision.
// Token and client come from bindAccountDeps, the provider from bindSkillsDeps.
import { IPC, type MarketplaceThumbs } from '../../shared/backend-contract';
import { readComponent } from '../marketplace-file-reader';
import { reconcileInstalls } from '../install-reconcile';
import { wrap } from '../handler-utils';
import { getAccountDeps } from './account';
import { skillsDeps } from './skills';
import { defineChannel, type MainChannelDef } from './channel-def';

/** The vote AND the plugin's new totals: the renderer moves the number from THIS response rather than
 *  re-fetching /stats, which is served max-age=300 and could not show the new count for five minutes. */
const thumbs = (r: MarketplaceThumbs): MarketplaceThumbs => ({ vote: r.vote, thumbs_up: r.thumbs_up, thumbs_down: r.thumbs_down });

export const marketplaceChannels: MainChannelDef[] = [
  // Which versions are installed (update detection) and the on-disk component paths (uninstall cascade).
  defineChannel({ name: IPC.MARKETPLACE_GET_PACKAGES, kind: 'handle', handler: () => skillsDeps().skillProvider.configStore.getPackages() }),
  // In-app file viewer: a plugin's SKILL.md / command / agent file, local copy first, else GitHub.
  defineChannel({
    name: IPC.MARKETPLACE_READ_COMPONENT, kind: 'handle', remoteAllowed: false,
    handler: async (args) => {
      try {
        return await readComponent(args, () => skillsDeps().skillProvider.listMarketplace());
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
  }),
  // ── Write endpoints, wrapped in ApiResult so the caller keeps the HTTP status (a custom Error's
  // fields do not survive the trip across the bridge). All go through main because the sign-in token lives here.
  defineChannel({
    // Open to a phone: reports an install count with the owner's sign-in; takes only an id, writes no file.
    name: IPC.MARKETPLACE_INSTALL, kind: 'handle',
    handler: ({ pluginId }) => wrap(async () => {
      const { client, store, installedSkillSource } = getAccountDeps();
      await client.postInstall(pluginId);
      // Report what is actually installed (one install can add several votable ids, and the Worker refuses
      // votes on unreported ones). Not awaited: bookkeeping.
      void reconcileInstalls(store, installedSkillSource);
    }),
  }),
  defineChannel({ name: IPC.MARKETPLACE_THUMB, kind: 'handle', handler: (input) => wrap(async () => thumbs(await getAccountDeps().client.setThumb(input))) }),
  // Totals come back WITH the vote, or a lit thumb can sit beside "No votes yet".
  defineChannel({ name: IPC.MARKETPLACE_THUMB_GET, kind: 'handle', handler: ({ plugin_id }) => wrap(async () => thumbs(await getAccountDeps().client.getThumb(plugin_id))) }),
  defineChannel({
    name: IPC.MARKETPLACE_COMMENT, kind: 'handle',
    handler: (input) => wrap(async () => { const r = await getAccountDeps().client.postComment(input); return { id: r.id, hidden: r.hidden }; }),
  }),
  defineChannel({ name: IPC.MARKETPLACE_THEME_LIKE, kind: 'handle', handler: ({ themeId }) => wrap(() => getAccountDeps().client.toggleThemeLike(themeId)) }),
  // Open to a phone: the same owner-signed write as a comment.
  defineChannel({ name: IPC.MARKETPLACE_REPORT_ITEM, kind: 'handle', handler: (input) => wrap(() => getAccountDeps().client.postItemReport(input)) }),
];
