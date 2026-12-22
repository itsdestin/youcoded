// llama.cpp's split-GGUF convention over MODEL IDs (cache-scan.ts owns the filename version): the running router reports
// one row per file, and main and renderer need the same answer.
//
// A split set is ONE model. Part 00001 is what the engine loads; parts 2..N hold only weights and cannot load, so anything
// that LISTS models must drop them.

const PART_ID_RE = /-(\d{5})-of-(\d{5})$/;

/** True for a split part that is NOT the loadable first part. Never offer one
 *  as a selectable model — it has no architecture header to load. */
export function isFollowerPart(modelId: string): boolean {
  const m = PART_ID_RE.exec(modelId);
  return m !== null && Number(m[1]) !== 1;
}

/** Drop the `-00001-of-00004` marker for display. Loading still uses the raw id
 *  — this is a label transform only. Never returns an empty string. */
export function stripSplitSuffix(modelId: string): string {
  return modelId.replace(PART_ID_RE, '') || modelId;
}
