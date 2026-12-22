import { EDIT_MAX_BYTES, editTier, type EditTier } from '../../../shared/artifacts/editable-path-policy';
import { canonicalize } from '../../../shared/artifacts/canonicalize';
import type { ArtifactRecord } from '../../../shared/artifacts/types';
import { rendersFromBytesOnly } from './RendererRegistry';
import { describeReadError } from './read-error-copy';
import type { ArtifactContentInfo } from './ActiveArtifactView';

/** Forward slashes throughout: a backslash projectRoot + '/' gives mixed separators on Windows. */
export function absoluteArtifactPath(projectRoot: string, a: Pick<ArtifactRecord, 'kind' | 'path' | 'absolutePath'>): string {
  return a.kind === 'internal'
    ? `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${a.path.replace(/\\/g, '/')}`
    : (a.absolutePath ?? a.path);
}

/**
 * The ONE answer to "may this artifact be edited?" (button, entering edit, restoring a draft,
 * save). Judged on SIZE, not a "truncated" flag that could go stale: above EDIT_MAX_BYTES the
 * pane holds only a prefix, and saving it would destroy the rest. Main cannot detect that.
 */
export function canEditArtifact(
  info: ArtifactContentInfo | null | undefined,
  content: string | null,
  tier: EditTier,
): boolean {
  // null content = loading, orphan or binary: nothing valid to save.
  // Older encodings are shown decoded; saving would rewrite their bytes as UTF-8.
  if (content === null || tier === 'denied' || info?.binary || info?.olderEncoding) return false;
  // Unknown size stays editable.
  return (info?.sizeBytes ?? 0) <= EDIT_MAX_BYTES;
}

/**
 * Whether a parked draft's file could take the draft now, by the editor's own rules. Only "not
 * there" or "not editable" is 'gone'; any other failed read says why, so the prompt can Retry.
 */
/** What a parked draft's row says when checking its file failed for a reason we don't know. */
export const DRAFT_READ_FAILED = "YouCoded couldn't read this file.";

export async function draftFileStatus(projectRoot: string, artifact: ArtifactRecord): Promise<'editable' | 'gone' | 'protected' | { error: string }> {
  if (rendersFromBytesOnly(artifact.path)) return 'gone';
  let res: any;
  try { res = await window.claude?.artifacts?.get(projectRoot, artifact.id); } catch (e) {
    // The message here is a raw IPC error: log it, show the plain sentence; the row offers Retry.
    console.error('[draftFileStatus] reading the file failed', e);
    return { error: DRAFT_READ_FAILED };
  }
  if (res && res.ok === true && res.orphan) return 'gone';
  // A protected location can never take the draft.
  if (res?.error === 'protected-path') return 'protected';
  if (!res || res.ok !== true) return { error: describeReadError(res?.error, res?.code) };
  const absolutePath = typeof res.resolvedPath === 'string' ? res.resolvedPath : absoluteArtifactPath(projectRoot, artifact);
  const info = { binary: res.binary, truncated: res.truncated, sizeBytes: res.sizeBytes, olderEncoding: res.olderEncoding };
  return canEditArtifact(info, typeof res.content === 'string' ? res.content : null, editTier(canonicalize(absolutePath, null))) ? 'editable' : 'gone';
}
