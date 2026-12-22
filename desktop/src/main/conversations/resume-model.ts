// resume-model.ts — the model for a resumed Claude Code conversation when the screen chose none.
// Main answers for every caller, from the conversation's own history.
import { claudeAliasForModelId } from '../../shared/model-ids';
import { readSessionTranscriptMeta } from '../session-browser';
import { readDefaults } from '../prefs-service';
import { getConversationStore } from './service';

export interface ResumeModelSources {
  /** Model of the last main-conversation assistant line in the local transcript, if any. */
  transcriptModelId: () => Promise<string | null | undefined>;
  /** The record's lastUsedModel id, which travels with a synced conversation. */
  storedModelId: () => Promise<string | null | undefined>;
  /** Saved default Claude model. */
  defaultModel: () => string | null | undefined | Promise<string | null | undefined>;
}

/** The `--model` alias, or undefined to leave it to Claude Code. A throwing or unrecognised
 *  source counts as silent. */
export async function resolveResumeModel(src: ResumeModelSources): Promise<string | undefined> {
  // Transcript first: it cannot hold a helper's model (helpers write their own files); an old
  // record can.
  for (const read of [src.transcriptModelId, src.storedModelId]) {
    try {
      const id = await read();
      const alias = id ? claudeAliasForModelId(id) : null;
      if (alias) return alias;
    } catch { /* silent source — try the next */ }
  }
  try {
    const fallback = await src.defaultModel();
    if (typeof fallback === 'string' && fallback) return fallback;
  } catch { /* no saved default */ }
  return undefined;
}

/** `opts` with the model filled in for a Claude Code resume that names none; a picked model wins.
 *  `jsonlPath` is the local transcript, if any. */
export async function withResumeModel<T extends { provider?: string; resumeSessionId?: string; model?: string }>(
  opts: T, jsonlPath: string | undefined,
): Promise<T> {
  if (opts.provider !== 'claude' || !opts.resumeSessionId || opts.model) return opts;
  const conversationId = opts.resumeSessionId;
  const model = await resolveResumeModel({
    transcriptModelId: async () => (jsonlPath ? (await readSessionTranscriptMeta(jsonlPath, false)).lastModelId : null),
    storedModelId: async () => (await getConversationStore()?.get('claude', conversationId))?.lastUsedModel?.modelId,
    defaultModel: async () => (await readDefaults()).model,
  });
  return model ? { ...opts, model } : opts;
}
