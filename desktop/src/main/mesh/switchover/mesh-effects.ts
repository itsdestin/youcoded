// The Mesh-side effects of the switch-over, built from a REAL MeshService: the one-time import (with claims). The old-sync side (last sync, turning old sync
// off, the backup lane) belongs to the app's sync code and is wired by the app's boot code behind the same fences. Old and new sync never run side by side: the driver (driver.ts)
// orders every step and the caller checks the rule after each one.
import type { MeshService } from '../service';
import { importOutcome } from './import';
import type { Outcome } from './driver';
import { type MeshChatKind } from '../../../shared/mesh-chat-kind';

export interface MeshEffectPaths {
  /** Where this device's Claude Code chat folders are (`projects`). */
  chatRoots: Array<{ runtime: MeshChatKind; dir: string }>;
  /** Today's sync copy of the chats (the "mirror"), when it exists. */
  oldSyncConversationsDir?: string;
  /** The switch-over folder (progress notes), outside the store. */
  folder: string;
}

export function meshSwitchEffects(svc: MeshService, p: MeshEffectPaths) {
  return {
    /** `run-import`: waits (named) when the device is not paired yet; claims every imported chat; combines identical copies once the other copies have arrived. */
    async runImport(): Promise<Outcome> {
      if (!svc.inSet()) return { ok: false, reason: 'this device is not paired yet, so it has no set to import into' };
      const pcs = svc.switchoverPieces();
      const o = await importOutcome({ sink: pcs.sink, roots: { chatRoots: p.chatRoots, oldSyncConversationsDir: p.oldSyncConversationsDir }, markerDir: p.folder, drainFeed: () => svc.chatFeedPoke(), mineByChat: pcs.mineByChat, feedView: pcs.feedView, onChatImported: pcs.onChatImported });
      if (o.ok) await pcs.settleClaims();
      return o;
    },
  };
}
