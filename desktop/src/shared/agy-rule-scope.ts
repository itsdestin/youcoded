// agy-rule-scope.ts — the name an Antigravity chat's saved "Always allow" answers are filed under, and how Settings reads it back.
// Shared because main writes it (agy/grants.ts) and the Permissions screen has to show the folder, not the storage key.

/** `antigravity:<fingerprint>:<folder>`. The fingerprint is main's (a hash of the folder); this only puts the parts together. */
export const agyScopeName = (fingerprint: string, cwd: string): string => `antigravity:${fingerprint}:${cwd}`;

/** The folder of an Antigravity entry, or null for any other saved entry. */
export function agyScopeFolder(scope: string | undefined): string | null {
  return /^antigravity:[0-9a-f]{16}:([\s\S]+)$/.exec(scope ?? '')?.[1] ?? null;
}
