// Per-provider image adaptation at request build. History keeps images in the tool result or user
// message that fetched them, but only direct Anthropic can carry one inside a tool result
// (openai-compatible would stringify it into base64), so each request adapts a COPY:
//  - nativeImageToolResults: pass through.
//  - otherwise: text placeholder, plus a synthetic user message with the image right after the tool
//    message.
//  - non-vision model: every image part in ANY message becomes a named placeholder, never pixels.
// Synthetic messages are never persisted or rendered; re-checked every request, so a model swap
// cannot leak images.
import type { ModelMessage } from 'ai';

export interface WireImageCaps { nativeImageToolResults: boolean; supportsVision: boolean }

const OMITTED_TEXT = '[image omitted: this model cannot view images]';
// Forward-pointing on purpose: it outperforms an unexplained placeholder. Carries the same label as
// the follow-up's "Image: <label>".
const forwardText = (label: string) =>
  `(the image "${label}" could not be embedded here — attached in the next message as "Image: ${label}", sent on your behalf)`;
// "(s)": the message may follow one or several tool results.
const provenanceText = (n: number) =>
  `Attached below: ${n === 1 ? 'the image' : `the ${n} images`} from the tool result(s) above, delivered automatically because this provider cannot carry images inside tool results. This is not a message the user typed.`;

type AnyPart = { type: string; [k: string]: unknown };

// The file part's `data` union, redeclared (@ai-sdk/provider-utils is only transitive) so reading
// `.data.data` on a non-'data' variant cannot compile.
type ToolResultFileData =
  | { type: 'data'; data: string | Uint8Array | ArrayBuffer | Buffer }
  | { type: 'url'; url: URL }
  | { type: 'reference'; reference: Record<string, unknown> }
  | { type: 'text'; text: string };

interface ToolResultFilePart {
  type: 'file';
  data: ToolResultFileData;
  mediaType: string;
  filename?: string;
  providerOptions?: Record<string, unknown>;
}

interface ToolResultLikePart extends AnyPart {
  type: 'tool-result';
  toolName?: string;
  output?: { type: string; value?: AnyPart[]; providerOptions?: Record<string, unknown> };
}

// One per content part, in source order.
type FlatPart =
  | { kind: 'text'; text: string }
  | { kind: 'file'; file: ToolResultFilePart }
  | { kind: 'other'; partType: string };

// Flattens a content output to text in source order. `renderFile` differs per branch. Unhandled kinds
// get a named placeholder so nothing vanishes silently.
function renderFlat(flat: FlatPart[], renderFile: (f: ToolResultFilePart) => string): string {
  return flat
    .map((p) => {
      if (p.kind === 'text') return p.text;
      if (p.kind === 'file') return renderFile(p.file);
      return `[part omitted: unsupported content type '${p.partType}']`;
    })
    .join('\n');
}

function hasImageParts(m: ModelMessage): boolean {
  const c = (m as { content: unknown }).content;
  if (!Array.isArray(c)) return false;
  return (c as AnyPart[]).some((p) =>
    p?.type === 'file'
    || (p?.type === 'tool-result' && (p as ToolResultLikePart).output?.type === 'content'));
}

export function adaptForWire(messages: ModelMessage[], caps: WireImageCaps): ModelMessage[] {
  // Image-free history is returned as the same array reference.
  if (!messages.some(hasImageParts)) return messages;

  const out: ModelMessage[] = [];
  for (const m of messages) {
    const content = (m as { content: unknown }).content;

    if (m.role === 'tool' && Array.isArray(content)) {
      const followUpParts: AnyPart[] = [];
      const newContent = (content as ToolResultLikePart[]).map((part) => {
        if (part?.type !== 'tool-result' || part.output?.type !== 'content') return part;
        const output = part.output;
        const toolName = part.toolName ?? 'tool result';
        // One walk in source order, so a placeholder sits where its image was.
        const flat: FlatPart[] = (output.value ?? []).map((v): FlatPart => {
          if (v?.type === 'text') return { kind: 'text', text: (v as unknown as { text: string }).text };
          if (v?.type === 'file') return { kind: 'file', file: v as unknown as ToolResultFilePart };
          return { kind: 'other', partType: String(v?.type ?? 'unknown') };
        });
        const fileCount = flat.reduce((n, p) => n + (p.kind === 'file' ? 1 : 0), 0);
        const label = (f: ToolResultFilePart) => f.filename ?? toolName;
        const textOutput = (value: string) => ({
          type: 'text' as const,
          value,
          // Keep the output's providerOptions.
          ...(output.providerOptions ? { providerOptions: output.providerOptions } : {}),
        });

        // Order matters: the non-vision strip first (even on Anthropic), then native pass-through
        // before the no-files flatten, then the split.
        if (!caps.supportsVision) {
          // One named placeholder per image.
          return { ...part, output: textOutput(renderFlat(flat, (f) => `[image omitted: ${label(f)} — this model cannot view images]`)) };
        }
        if (caps.nativeImageToolResults) return part;
        if (!fileCount) {
          // No file part exists here; if that broke, fail loudly with user-readable copy.
          return {
            ...part,
            output: textOutput(renderFlat(flat, () => {
              throw new Error('Internal error while preparing an image for this model. Please report this bug.');
            })),
          };
        }

        for (const p of flat) {
          if (p.kind !== 'file') continue;
          // Label each so several pictures can be told apart.
          followUpParts.push({ type: 'text', text: `Image: ${label(p.file)}` });
          // Unwrap {type:'data'} for consistency; other variants pass through (`.data.data` on them
          // is undefined and would send an empty file).
          followUpParts.push({ ...p.file, data: p.file.data?.type === 'data' ? p.file.data.data : p.file.data });
        }
        // Each note sits where its image was and carries the same label.
        return { ...part, output: textOutput(renderFlat(flat, (f) => forwardText(label(f)))) };
      });
      out.push({ ...(m as object), content: newContent } as ModelMessage);
      if (followUpParts.length) {
        const imageCount = followUpParts.filter((p) => p.type === 'file').length;
        // `as any`: hand-built mixed parts don't match UserContent's union.
        out.push({
          role: 'user',
          content: [{ type: 'text', text: provenanceText(imageCount) }, ...followUpParts],
        } as any);
      }
      continue;
    }

    if (!caps.supportsVision && Array.isArray(content)) {
      // Every other role too: hasImageParts takes the slow path for any role, so an unrewritten one
      // would send pixels to a model that cannot see.
      out.push({
        ...(m as object),
        content: (content as AnyPart[]).map((p) => (p?.type === 'file' ? { type: 'text', text: OMITTED_TEXT } : p)),
      } as ModelMessage);
      continue;
    }

    out.push(m);
  }
  return out;
}

// The AI SDK base64-encodes image Buffers every step in slow JS (seconds with many pictures) and
// passes strings through, so encode once natively and cache. History keeps its Buffers.
const base64Cache = new WeakMap<Uint8Array, string>();
export const wireBase64Stats = { encoded: 0 };
function b64(buf: Uint8Array): string {
  let s = base64Cache.get(buf);
  if (s === undefined) {
    s = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('base64');
    base64Cache.set(buf, s);
    wireBase64Stats.encoded++;
  }
  return s;
}
const isImageFile = (p: any) => p?.type === 'file' && typeof p.mediaType === 'string' && p.mediaType.startsWith('image/');
// Returns the SAME object when there is nothing to encode.
function encodeFilePart(p: any): any {
  if (!isImageFile(p)) return p;
  const d = p.data;
  if (d instanceof Uint8Array) return { ...p, data: { type: 'data', data: b64(d) } };
  if (d && d.type === 'data' && d.data instanceof Uint8Array) return { ...p, data: { type: 'data', data: b64(d.data) } };
  return p;
}
// Copy-on-write; history is never mutated.
export function encodeImagesForWire(messages: ModelMessage[]): ModelMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    const content = (m as { content: unknown }).content;
    if (!Array.isArray(content)) return m;
    let mChanged = false;
    const next = (content as any[]).map((part) => {
      if (part?.type === 'file') {
        const e = encodeFilePart(part);
        if (e !== part) mChanged = true;
        return e;
      }
      const v = part?.type === 'tool-result' && part.output?.type === 'content' ? part.output.value : null;
      if (Array.isArray(v) && v.some(isImageFile)) {
        const nv = v.map(encodeFilePart);
        if (nv.some((x: any, i: number) => x !== v[i])) {
          mChanged = true;
          return { ...part, output: { ...part.output, value: nv } };
        }
      }
      return part;
    });
    if (!mChanged) return m;
    changed = true;
    return { ...m, content: next } as ModelMessage;
  });
  return changed ? out : messages;
}
