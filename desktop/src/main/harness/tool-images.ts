// The tool pictures a chat's model can see: each result's image paths are resolved under the per-turn budget and an
// unchanged picture is not sent twice. Whatever drops or trims history must forget them, or Read claims one is visible
// when it is not.
import * as fs from 'fs';
import * as path from 'path';
import type { ModelMessage } from 'ai';
import { readImageFromDisk, MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES_PER_TURN, MAX_ATTACHMENT_BYTES, imageNote } from './image-support';
import type { ImageLimits } from './capability-profile';
import type { ToolResultPayload } from './tools/types';

/** Path to what was sent for it. */
export type SeenImages = Map<string, { mtime: number; toolCallId: string }>;

/** Forget images whose result is not in the trimmed window, or a re-Read says "already visible" and withholds it. */
export function keepShownImages(seen: SeenImages, fitted: ModelMessage[]): void {
  if (seen.size === 0) return;
  const inView = new Set<string>();
  for (const m of fitted) {
    if ((m as any).role !== 'tool' || !Array.isArray((m as any).content)) continue;
    for (const part of (m as any).content) {
      if (part?.type === 'tool-result' && part.output?.type === 'content' && Array.isArray(part.output.value)
        && part.output.value.some((v: any) => v?.type === 'file')) inView.add(part.toolCallId);
    }
  }
  for (const [p, shown] of seen) if (!inView.has(shown.toolCallId)) seen.delete(p);
}

/** Resolves a tool's image paths under the per-turn budget and dedupe, noting each skip in the result text. `budget`
 *  is shared by the turn's calls. Vision is gated by Read and wire-adapter. */
export function deliverToolImages(
  seen: SeenImages,
  payload: ToolResultPayload,
  budget: { count: number; bytes: number },
  toolCallId: string,
  limits: ImageLimits,
): { text: string; images: Array<{ path: string; mediaType: string; data: Buffer; filename: string }>; labels?: string[] } {
  const paths = payload.images ?? [];
  if (!paths.length) return { text: payload.text, images: [] };
  let text = payload.text;
  const images: Array<{ path: string; mediaType: string; data: Buffer; filename: string }> = [];
  for (const p of paths) {
    // The file may have vanished since the tool checked. Notes use the label, never a cache filename.
    const label = payload.imageLabels?.[paths.indexOf(p)] ?? path.basename(p);   // N9: a derivative keeps its ORIGINAL name
    let mtime: number;
    try { mtime = fs.statSync(p).mtimeMs; } catch {
      text += `\n[image not attached: ${label} is no longer readable]`; continue;
    }
    if (seen.get(p)?.mtime === mtime) {
      text += `\n[image not re-attached: ${label} is unchanged and already visible earlier in this conversation]`; continue;
    }
    if (budget.count >= MAX_IMAGES_PER_TURN) {
      text += `\n[image not attached: ${label} is over the ${MAX_IMAGES_PER_TURN}-images-per-turn budget — ask again next turn if you still need it]`; continue;
    }
    // Refuse an over-limit picture before it enters history: every later request would resend it.
    const img = readImageFromDisk(p, limits);
    if (!img.ok) {
      // The same note a rebuild writes.
      if (img.reason === 'oversized') text += `\n${imageNote({ kind: 'oversized', label, width: img.width ?? 0, height: img.height ?? 0 })}`;
      else if (img.reason === 'undeliverable') text += `\n[image not attached: ${label} is not a deliverable image format]`;
      else if (img.reason === 'too-many-bytes') text += `\n[image not attached: ${label} exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB per-image size limit]`;
      else text += `\n[image not attached: ${label} could not be read]`;
      continue;
    }
    if (budget.bytes + img.data.length > MAX_IMAGE_BYTES_PER_TURN) {
      text += `\n[image not attached: ${label} is over the ${MAX_IMAGE_BYTES_PER_TURN / (1024 * 1024)} MB-per-turn image budget]`; continue;
    }
    budget.count += 1; budget.bytes += img.data.length;
    seen.set(p, { mtime, toolCallId });
    // Labelled by the original filename, not the cache name or tool name.
    images.push({ path: p, mediaType: img.mediaType, data: img.data, filename: label });
  }
  // Saved so a reopen names files the same way.
  return { text, images, ...(payload.imageLabels ? { labels: images.map((i) => i.filename) } : {}) };
}
