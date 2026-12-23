// tags.ts — the tag registry channels (tags:list / create / update / delete), one body for both doors.
import { IPC } from '../../shared/backend-contract';
import { isTagColor, type TagColor } from '../../shared/tags';
import { getTagRegistry, listTagsForHost } from '../conversations/tag-registry-service';
import { emitConversationMetaChanged } from '../conversations/service';
import { defineChannel, type MainChannelDef } from './channel-def';

const registryUnavailable = { ok: false as const, error: 'tag registry unavailable' };
const failure = (e: unknown) => ({ ok: false as const, error: (e as Error)?.message || String(e) });

export const tagsChannels: MainChannelDef[] = [
  // A failed read answers { ok: false, error }, never [] — see listTagsForHost for why
  // (ast-grep rule tags-list-no-empty-fallback pins this entry).
  defineChannel({ name: IPC.TAGS_LIST, kind: 'handle', handler: () => listTagsForHost() }),

  defineChannel({
    name: IPC.TAGS_CREATE, kind: 'handle',
    handler: async (payload, ctx) => {
      const reg = getTagRegistry();
      if (!reg) return registryUnavailable;
      const color: TagColor = isTagColor(payload?.color) ? payload.color : 'tag-gray';
      try {
        const tag = await reg.create(String(payload?.label ?? ''), color);
        // Every screen: this computer's windows (buddy + main share the registry) and every phone.
        ctx.broadcast(IPC.TAGS_CHANGED, {});
        return { ok: true as const, tag };
      } catch (e) { return failure(e); }
    },
  }),

  defineChannel({
    name: IPC.TAGS_UPDATE, kind: 'handle',
    handler: async (payload, ctx) => {
      const reg = getTagRegistry();
      if (!reg) return registryUnavailable;
      const patch = payload?.patch;
      const clean: { label?: string; color?: TagColor; archived?: boolean } = {};
      if (patch?.label !== undefined) clean.label = String(patch.label);
      if (patch?.color !== undefined) clean.color = isTagColor(patch.color) ? patch.color : 'tag-gray';
      if (patch?.archived !== undefined) clean.archived = !!patch.archived;
      try {
        const tag = await reg.update(String(payload?.id), clean);
        ctx.broadcast(IPC.TAGS_CHANGED, {});
        // The chatsearch index copies tag labels (meta-builder.ts), so a rename must refresh it.
        emitConversationMetaChanged();
        return { ok: true as const, tag };
      } catch (e) { return failure(e); }
    },
  }),

  defineChannel({
    name: IPC.TAGS_DELETE, kind: 'handle',
    handler: async (payload, ctx) => {
      const reg = getTagRegistry();
      if (!reg) return registryUnavailable;
      try {
        await reg.delete(String(payload?.id));
        ctx.broadcast(IPC.TAGS_CHANGED, {});
        // A deleted tag's label must drop out of the index too.
        emitConversationMetaChanged();
        return { ok: true as const };
      } catch (e) { return failure(e); }
    },
  }),
];
