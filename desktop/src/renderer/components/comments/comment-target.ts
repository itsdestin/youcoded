import type { ArtifactRecord } from '../../../shared/artifacts/types';

/** Where a file's comments are kept (`useDocComments`, and `data-doc-path`).
 *  An `external` record's `path` is only its file name, so it goes by its absolute location
 *  with no project: otherwise two outside files of one name would share comments, and the
 *  assistant could not find them. */
export function commentTargetFor(
  artifact: Pick<ArtifactRecord, 'kind' | 'path' | 'absolutePath'>,
  projectRoot: string | undefined,
): { path: string; projectRoot: string | undefined } {
  return artifact.kind === 'external' && artifact.absolutePath
    ? { path: artifact.absolutePath, projectRoot: undefined }
    : { path: artifact.path, projectRoot };
}
