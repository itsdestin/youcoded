// Pure image rewrites over model history, applied by HarnessSession (kept out of its line budget).
import * as path from 'path';
import type { ModelMessage } from 'ai';
import type { ImageLimits } from './capability-profile';
import type { ModelAttachment, UserPart } from './busy-message-boundary';
import { readImageFromDisk, deliverableImageMediaType, imageNote, parseImageNote, downscaledNote, UNDELIVERABLE_IMAGE_EXTENSIONS, imageDimensions, withinImageLimits, patchCount } from './image-support';

/** Rewrite history so no image part exceeds `limits`: an oversized picture becomes a note (same
 * length, order and tool pairing; basenames as labels). Null when nothing changed, so the caller
 * does not invalidate a published checkpoint. Untouched messages keep identity. */
export function collapseOversizedImageParts(history: ModelMessage[], limits: ImageLimits): ModelMessage[] | null {
  return collapseImageParts(history, (_part, buf) => {
    if (!Buffer.isBuffer(buf)) return null;
    const dims = imageDimensions(buf);
    return dims && !withinImageLimits(dims, limits) ? dims : null;
  });
}

export type ShrinkFn = (bytes: Buffer, limits: ImageLimits) => Promise<{ bytes: Buffer; mediaType: string } | null>;

// Shrink (when `shrink` given) else note oversized pictures, then apply the count cap. Size first, so
// fewer old pictures are dropped. Null when unchanged.
export async function fitHistoryToImageLimits(history: ModelMessage[], limits: ImageLimits,
  shrinker?: { shrinkBytes?: ShrinkFn }, signal?: AbortSignal): Promise<ModelMessage[] | null> {
  // No shrinkBytes: drop to the note. The signal skips the serial queue after Stop.
  const shrunk = shrinker?.shrinkBytes ? await shrinkOversizedImageParts(history, limits,
    (b, l) => signal?.aborted ? Promise.resolve(null) : shrinker.shrinkBytes!(b, l)) : null;
  return fitHistoryToImageLimitsSync(shrunk ?? history, limits) ?? shrunk;
}

// Oversized to note, then the count cap.
export function fitHistoryToImageLimitsSync(history: ModelMessage[], limits: ImageLimits): ModelMessage[] | null {
  const sized = collapseOversizedImageParts(history, limits);
  const counted = limits.maxImagesPerRequest === undefined ? null : collapseExcessImageParts(sized ?? history, limits.maxImagesPerRequest);
  return counted ?? sized;
}

/** Replace over-limit pictures with smaller copies (one that cannot shrink is left for the note), so a
 * tightened provider limit keeps them. Trade-off: the copy is memory-only, so the private checkpoint
 * stops publishing and reopen uses the ordinary rebuild. */
async function shrinkOversizedImageParts(history: ModelMessage[], limits: ImageLimits, shrink: ShrinkFn): Promise<ModelMessage[] | null> {
  const over = (buf: unknown) => { const d = Buffer.isBuffer(buf) ? imageDimensions(buf) : null; return !!d && !withinImageLimits(d, limits); };
  const replaced = new Map<Buffer, { bytes: Buffer; mediaType: string }>();
  for (const m of history) {
    const content = (m as any).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const values = m.role === 'tool' && part?.type === 'tool-result' && part.output?.type === 'content' && Array.isArray(part.output.value)
        ? part.output.value.filter((v: any) => v?.type === 'file' && v.data?.type === 'data').map((v: any) => v.data.data)
        : m.role === 'user' && part?.type === 'file' ? [part.data] : [];
      for (const buf of values) if (over(buf) && !replaced.has(buf)) {
        const out = await shrink(buf, limits);
        // Re-check: a misjudged shrink must not send an over-limit copy.
        if (out && !over(out.bytes)) replaced.set(buf, out);
      }
    }
  }
  if (!replaced.size) return null;
  return history.map((m) => {
    const content = (m as any).content;
    if (!Array.isArray(content)) return m;
    let touched = false;
    const parts = content.map((part: any) => {
      if (m.role === 'user' && part?.type === 'file' && replaced.has(part.data)) {
        touched = true; const r = replaced.get(part.data)!;
        return { ...part, data: r.bytes, mediaType: r.mediaType };
      }
      if (m.role !== 'tool' || part?.type !== 'tool-result' || part.output?.type !== 'content' || !Array.isArray(part.output.value)) return part;
      let hit = false;
      const value = part.output.value.map((v: any) => {
        const r = v?.type === 'file' && v.data?.type === 'data' ? replaced.get(v.data.data) : undefined;
        if (!r) return v;
        hit = true;
        return { ...v, mediaType: r.mediaType, data: { type: 'data', data: r.bytes } };
      });
      if (!hit) return part;
      touched = true;
      return { ...part, output: { ...part.output, value } };
    });
    return touched ? ({ ...(m as object), content: parts } as ModelMessage) : m;
  });
}

/** For when the provider's patch count disagrees with ours: collapse the largest pictures (ties:
 * newest first) until R - removed <= L, else every later send fails the same way. Unmeasurable
 * parts are left alone. */
export function collapseLargestImageParts(history: ModelMessage[], requiredPatches: number, limitPatches: number): ModelMessage[] | null {
  const found: Array<{ part: object; dims: { width: number; height: number }; patches: number; order: number }> = [];
  collapseImageParts(history, (part, buf) => {
    const dims = Buffer.isBuffer(buf) ? imageDimensions(buf) : null;
    if (dims) found.push({ part, dims, patches: patchCount(dims.width, dims.height), order: found.length });
    return null;   // survey only
  });
  found.sort((a, b) => b.patches - a.patches || b.order - a.order);
  const chosen = new Map<object, { width: number; height: number }>();
  let removed = 0;
  for (const f of found) {
    if (requiredPatches - removed <= limitPatches) break;
    chosen.set(f.part, f.dims); removed += f.patches;
  }
  return chosen.size ? collapseImageParts(history, (part) => chosen.get(part) ?? null) : null;
}

/** Past `max` pictures keep only the newest 80%, since a per-request cap (Anthropic: 100) would refuse
 * every later send. */
export function collapseExcessImageParts(history: ModelMessage[], max: number): ModelMessage[] | null {
  // A PDF is also a `file` part: not a picture.
  const isPicture = (part: any) => typeof part?.mediaType === 'string' && part.mediaType.startsWith('image/');
  let total = 0;
  collapseImageParts(history, (part) => { if (isPicture(part)) total++; return null; });   // survey only
  if (total <= max) return null;
  // Drop to 80% in one batch: one per turn would rewrite early history and miss the prompt cache every time.
  let drop = total - Math.floor(Math.max(0, max) * 0.8);
  return collapseImageParts(history, () => null, (label, part) => {
    if (drop <= 0 || !isPicture(part)) return null;
    drop--;
    return imageNote({ kind: 'unavailable', label, reason: 'over-count' });
  });
}

// Each shrunk picture in a user message with its "downscaled" note, matched by the size it was shown at, in order.
// A size shared with an unshrunk picture cannot be told apart, so it matches nothing. content[0] is the person's words.
function downscaledParts(content: any[]): Map<unknown, { part: unknown; label: string }> {
  const notes = content.slice(1).flatMap((part) => {
    const n = part?.type === 'text' ? parseImageNote(part.text) : null;
    return n?.kind === 'downscaled' ? [{ part, label: n.label, size: `${n.shownWidth}x${n.shownHeight}` }] : [];
  });
  const pictures = content.flatMap((part) => {
    const d = part?.type === 'file' && Buffer.isBuffer(part.data) ? imageDimensions(part.data) : null;
    return d ? [{ part, size: `${d.width}x${d.height}` }] : [];
  });
  const found = new Map<unknown, { part: unknown; label: string }>();
  for (const { part, size } of pictures) {
    const same = pictures.filter((p) => p.size === size);
    const its = notes.filter((n) => n.size === size);
    if (its.length === same.length) found.set(part, its[same.findIndex((p) => p.part === part)]);
  }
  return found;
}

// `pick` gives the size for an image that must go (null keeps it); `pickNote`, asked first, a finished note.
function collapseImageParts(history: ModelMessage[], pick: (part: object, buf: unknown) => { width: number; height: number } | null,
  pickNote?: (label: string, part: object) => string | null): ModelMessage[] | null {
  let changed = false;
  const next = history.map((m) => {
    const content = (m as any).content;
    if (!Array.isArray(content)) return m;
    if (m.role === 'tool') {
      let touched = false;
      const parts = content.map((part: any) => {
        if (part?.type !== 'tool-result' || part.output?.type !== 'content' || !Array.isArray(part.output.value)) return part;
        const texts: string[] = []; const files: any[] = []; const notes: string[] = [];
        for (const v of part.output.value) {
          const isImage = v?.type === 'file' && v.data?.type === 'data';
          const label = v?.filename ?? part.toolName ?? 'image';
          const ready = isImage && pickNote ? pickNote(label, v) : null;
          const dims = isImage && !ready ? pick(v, v.data.data) : null;
          if (ready) notes.push(ready);
          else if (dims) notes.push(imageNote({ kind: 'oversized', label, width: dims.width, height: dims.height }));
          else if (v?.type === 'text') texts.push(v.text);
          else files.push(v);
        }
        if (!notes.length) return part;
        touched = true;
        // Same shape history-rebuild writes for a refused picture.
        const text = texts.join('\n') + notes.map((n) => `\n${n}`).join('');
        return { ...part, output: files.length ? { type: 'content', value: [{ type: 'text', text }, ...files] } : { type: 'text', value: text } };
      });
      if (!touched) return m;
      changed = true;
      return { ...(m as object), content: parts } as ModelMessage;
    }
    if (m.role === 'user') {
      const kept: any[] = []; const notes: any[] = []; const stale = new Set<unknown>();
      const shrunk = downscaledParts(content);
      for (const p of content) {
        const own = shrunk.get(p);
        const label = own?.label ?? 'image';
        const ready = p?.type === 'file' && pickNote ? pickNote(label, p) : null;
        const dims = p?.type === 'file' && !ready ? pick(p, p.data) : null;
        if (ready) notes.push({ type: 'text', text: ready });
        else if (dims) notes.push({ type: 'text', text: imageNote({ kind: 'oversized', label, width: dims.width, height: dims.height }) });
        else { kept.push(p); continue; }
        // The picture is gone, so "shown smaller" is no longer true of it.
        if (own) stale.add(own.part);
      }
      if (!notes.length) return m;
      changed = true;
      return { ...(m as object), content: [...kept.filter((p) => !stale.has(p)), ...notes] } as ModelMessage;
    }
    return m;
  });
  return changed ? next : null;
}

// Delivered pictures first, then a note for each the model did NOT get, so it never assumes it saw
// one. Never throws.
export function userAttachmentParts(entries: ModelAttachment[], limits: ImageLimits): UserPart[] {
  const files: UserPart[] = []; const notes: UserPart[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' && 'prepareFailed' in entry) {
      // Give the preparer's reason, never "above size limit" for a file we could not decode.
      notes.push({ type: 'text', text: imageNote({ kind: 'unavailable', label: path.basename(entry.path), reason: 'prepare-failed', detail: entry.prepareFailed }) });
      continue;
    }
    const p = typeof entry === 'string' ? entry : entry.path;
    // Only image-shaped paths get a note; a PDF or text path is already in the text.
    if (!deliverableImageMediaType(p) && !UNDELIVERABLE_IMAGE_EXTENSIONS.has(path.extname(p).toLowerCase())) continue;
    const img = readImageFromDisk(p, limits);   // shared reader
    if (img.ok) {
      files.push({ type: 'file', mediaType: img.mediaType, data: img.data });
      // Say the copy is downscaled, or a blurred screenshot reads as the real one. No extra read.
      const note = typeof entry === 'string' ? null : downscaledNote(entry.original, img);
      if (note) notes.push({ type: 'text', text: note });
    }
    else if (img.reason === 'oversized') notes.push({ type: 'text', text: imageNote({ kind: 'oversized', label: path.basename(p), width: img.width ?? 0, height: img.height ?? 0 }) });
    else notes.push({ type: 'text', text: imageNote({ kind: 'unavailable', label: path.basename(p), reason: img.reason }) });
  }
  return [...files, ...notes];
}
