// Resolves a harnessId to the runtime preset. The ONE place legacy 'chat' maps to Assistant; unknown
// ids (from a newer app) also fall back so the session resumes.
import { ASSISTANT_PRESET, CODER_PRESET, type HarnessManifest } from '../../shared/harness-manifest';
import type { WorkingPermissionMode, PermissionRule } from '../../shared/permission-types';
import { ASSISTANT_DEFAULT_BODY } from './prompts/assistant-default';
import { CODER_DEFAULT_BODY } from './prompts/coder-default';

export interface ResolvedPreset {
  manifest: HarnessManifest;
  body: string;
  defaultMode: WorkingPermissionMode;
  presetRules: PermissionRule[];
}

const BODIES: Record<string, string> = { assistant: ASSISTANT_DEFAULT_BODY, coder: CODER_DEFAULT_BODY };

export function resolvePreset(harnessId: string | undefined, manifestOverride?: HarnessManifest): ResolvedPreset {
  const manifest = manifestOverride
    ?? (harnessId === 'coder' ? CODER_PRESET : ASSISTANT_PRESET);
  const policy = manifest.permissionPolicy;
  const defaultMode: WorkingPermissionMode = typeof policy === 'string' ? policy : 'ask';
  const presetRules: PermissionRule[] = typeof policy === 'string'
    ? []
    : Object.entries(policy).map(([tool, action]) => ({ tool, action }));
  return { manifest, body: BODIES[manifest.id] ?? ASSISTANT_DEFAULT_BODY, defaultMode, presetRules };
}
