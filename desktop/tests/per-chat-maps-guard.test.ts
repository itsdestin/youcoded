// Every per-chat Map/Set held by the main-side owners of chat state is listed here with how it is
// cleaned: 'forget' (the owner's forget()/destroy() path), 'registry' (SessionManager.onSessionClose)
// or 'exempt: <why>'. Adding one to these files fails until it is listed.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const F = 'forget';
const LISTS: Record<string, Record<string, string>> = {
  'session-manager.ts': { sessions: F, handoffStops: F, handoffStopping: F, ptySizes: F, inputBlocked: F, keptOpen: F },
  'session-live.ts': { timers: F, lastCompactStart: F, compactsRunning: F, clearTimers: F, lastClearAt: F, popupTimers: F, pendingModel: F, directReceipts: F, outputTails: F, firstOutputAt: F, stopTargets: F, modeSettle: F, modeStepAt: F },
  'claude-queue-runtime.ts': { bindings: F, issues: F, composerBusy: F, settleTimers: F, republishTimers: F, noted: F, reveals: F, releasing: 'exempt: holds an incarnation only while its old link is being released' },
  'session-screens.ts': { per: F, sizes: F, queueWaiters: F, updateWaiters: F },
  'session-record.ts': { records: F, gone: 'exempt: tombstones, capped at TOMBSTONES_MAX', extraSummaryListeners: 'exempt: app-wide listeners, not per chat' },
  'harness/hosted-shells.ts': { registries: F, sidecars: F, restores: F, draining: 'exempt: emptied when the kill settles' },
  'harness/specialists/parent-deliveries.ts': { pendingDeliveryParents: F, inMemoryFallback: F, pendingHostNotices: F, receipts: 'exempt: a local variable inside one function' },
  'harness/specialists/delegations.ts': { unwrittenOutcomes: 'exempt: emptied by its own bounded retries' },
  'harness/chat-model-settings.ts': {
    contextModes: F, effortFor: F, reasoningFacts: 'exempt: keyed by model (a catalog fact), not per chat',
    contextSizeWrites: 'exempt: each save removes itself when it settles',
    effortWrites: 'exempt: each save removes itself when it settles (same as contextSizeWrites)',
  },
  'harness/native-session-host.ts': {
    live: F, modelRefs: 'exempt: keyed by model, released per chat', specialistMetaByChildId: F,
    modeFor: 'exempt: one short word per chat, kept on purpose so the chosen mode survives close and resume',
    rememberedFor: F, childrenOf: F, takenNamesOf: F, specialistSlots: F, activeWriterChild: F, specialistSpawnCounts: F,
    presetFor: F, pageNotes: F, lastQueueAnnounced: F, destroying: 'exempt: holds a teardown only while it runs',
  },
};

const FIELD = /^[ \t]*(?:private |readonly |public )*([A-Za-z_]+)[!?]?(?:: [^=\n]+)? = new (?:Map|Set)\b/gm;

describe('per-chat lists are all accounted for', () => {
  for (const [file, expected] of Object.entries(LISTS)) {
    it(file, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', file), 'utf8');
      const found = [...src.matchAll(FIELD)].map((m) => m[1]).sort();
      expect(found).toEqual(Object.keys(expected).sort());
    });
  }
});
