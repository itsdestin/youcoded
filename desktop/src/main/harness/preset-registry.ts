// Resolves a harnessId to the runtime preset. The ONE place legacy 'chat' maps to Assistant; unknown
// ids (from a newer app) also fall back so the session resumes.
import { ASSISTANT_PRESET, CODER_PRESET, type HarnessManifest } from '../../shared/harness-manifest';
import type { WorkingPermissionMode, PermissionRule } from '../../shared/permission-types';
import { ASSISTANT_DEFAULT_BODY } from './prompts/assistant-default';
import { CODER_DEFAULT_BODY } from './prompts/coder-default';
import { groupsOfManifest } from './preset-store';
import { TOOL_GROUPS } from '../../shared/assistant-types';

export interface ResolvedPreset {
  manifest: HarnessManifest;
  body: string;
  defaultMode: WorkingPermissionMode;
  presetRules: PermissionRule[];
  /** Tools a person switched off. They are never attached; presetRules could be overridden by other layers. */
  blockedTools: ReadonlySet<string>;
  noConnectedServices: boolean;
  /** One of the person's own assistants. */
  custom: boolean;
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
  return { manifest, body: BODIES[manifest.id] ?? ASSISTANT_DEFAULT_BODY, defaultMode, presetRules, blockedTools: new Set(), noConnectedServices: false, custom: false };
}

/** `manifest` must come from readAssistantManifest, which has already dropped anything that could widen permissions.
 *  The instructions replace only the preset part of the prompt: the app's own working and permission rules
 *  (prompts/shared-doctrine.ts) are appended after it whatever they say. */
export function presetFromAssistant(manifest: HarnessManifest): ResolvedPreset {
  const on = groupsOfManifest(manifest);
  const off = TOOL_GROUPS.filter((g) => !on.includes(g.id));
  // Without this the model is told to find another way to do anything it has no tool for.
  const note = off.length
    ? `\n\nSwitched off for this assistant: ${off.map((g) => g.label.toLowerCase()).join(', ')}. You do not have those tools. Say so if asked, and do not work around it.`
    : '';
  return {
    manifest,
    body: manifest.systemPrompt + note,
    defaultMode: manifest.permissionPolicy === 'auto-edit' ? 'auto-edit' : 'ask',
    presetRules: [],
    blockedTools: new Set(off.flatMap((g) => g.tools)),
    noConnectedServices: !on.includes('connected'),
    custom: true,
  };
}
