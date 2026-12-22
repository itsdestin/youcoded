// src/main/conversations/tag-registry-service.ts
// Singleton for the tag registry, rooted in the Personal space; works with sync off.
import path from 'node:path';
import { createTagRegistry, TagRegistry } from './tag-registry';
import { getManagedRoots } from '../sync-spaces/service';
import type { TagRecord } from '../../shared/tags';

let registry: TagRegistry | null = null;

export function getTagRegistry(): TagRegistry | null { return registry; }

/**
 * The `tags:list` answer for both hosts: the list or `{ ok: false, error }`, never [] for a failed
 * read (screens would say "No tags yet"). No guessed cause.
 */
export async function listTagsForHost(): Promise<TagRecord[] | { ok: false; error: string }> {
  if (!registry) return { ok: false, error: "tag storage isn't available" };
  try {
    return await registry.list();
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.message ? e.message : 'the tag list could not be read' };
  }
}

export function startTagRegistry(opts?: { tagsRoot?: string }): void {
  stopTagRegistry();
  const personalRoot = getManagedRoots()?.personalRoot;
  const root = opts?.tagsRoot ?? (personalRoot ? path.join(personalRoot, 'Tags') : null);
  if (!root) return; // no managed roots: registry stays off this launch
  registry = createTagRegistry(root);
}

function stopTagRegistry(): void {
  registry = null;
}
