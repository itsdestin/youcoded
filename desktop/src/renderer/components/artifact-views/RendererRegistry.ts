// desktop/src/renderer/components/artifact-views/RendererRegistry.ts
import { ComponentType, lazy } from 'react';
import { MarkdownView } from './MarkdownView';
import { CsvView } from './CsvView';
import { ImageView } from './ImageView';
import { HtmlView } from './HtmlView';
import { BinaryFallback } from './BinaryFallback';
import type { ArtifactViewProps } from './types';

export type { ArtifactViewProps } from './types';

type ViewSpec = ComponentType<ArtifactViewProps>;

// Heavy viewers are lazy, so their bundles load only when such a file is opened.
const PdfView = lazy(() => import('./PdfView').then((m) => ({ default: m.PdfView })));
// ViewerErrorBoundary is required around the render: lazy() throws chunk-load failures
// (e.g. offline Android).
const CodeEditorView = lazy(() => import('./CodeEditorView').then((m) => ({ default: m.CodeEditorView })));
const DocxView = lazy(() => import('./DocxView').then((m) => ({ default: m.DocxView })));
const XlsxView = lazy(() => import('./XlsxView').then((m) => ({ default: m.XlsxView })));

const REGISTRY: Record<string, ViewSpec> = {
  md: MarkdownView,
  markdown: MarkdownView,
  txt: MarkdownView, // shares the textarea path
  ts: CodeEditorView,
  tsx: CodeEditorView,
  js: CodeEditorView,
  jsx: CodeEditorView,
  py: CodeEditorView,
  css: CodeEditorView,
  json: CodeEditorView,
  yaml: CodeEditorView,
  yml: CodeEditorView,
  png: ImageView,
  jpg: ImageView,
  jpeg: ImageView,
  gif: ImageView,
  webp: ImageView,
  bmp: ImageView,
  ico: ImageView,
  avif: ImageView,
  html: HtmlView,
  htm: HtmlView,
  svg: ImageView,
  pdf: PdfView,
  docx: DocxView,
  xlsx: XlsxView,
    // CSV/TSV get a grid, from the `content` prop.
  csv: CsvView,
  tsv: CsvView,
};

/**
 * The component for EDIT mode: most read viewers have no edit UI. Markdown and txt keep
 * MarkdownView's textarea; every other text file edits in CodeMirror.
 */
export function getEditViewer(path: string): ViewSpec {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'md' || ext === 'markdown' || ext === 'txt') return MarkdownView;
  return CodeEditorView;
}

// These render from the text `content` prop, so a file whose bytes sniffed binary
// (content:null) must fall back to BinaryFallback; HtmlView would say "Loading…" forever.
const TEXT_CONTENT_VIEWERS: ReadonlySet<ViewSpec> = new Set([MarkdownView, CodeEditorView, CsvView, HtmlView]);

// Files whose viewer reads its own bytes and is not text: skip the text fetch, which would
// apply the editor's 2 MB cap to a photo. Derived from the two sets above so they cannot
// drift. SVG is the exception: ImageView renders it, but it is editable text.
export function rendersFromBytesOnly(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'svg') return false;
  const hit = REGISTRY[ext];
  return !!hit && !TEXT_CONTENT_VIEWERS.has(hit);
}

/** True when this viewer renders the `content` string, so it can be showing only a prefix
 *  (gates the partial-view banner). */
export function isTextContentViewer(v: unknown): boolean {
  return TEXT_CONTENT_VIEWERS.has(v as ViewSpec);
}

// Lets ActiveArtifactView ask "is this CodeMirror" without importing the lazy chunk.
export function isCodeEditorViewer(v: unknown): boolean {
  return v === CodeEditorView;
}

// The two binary viewers that also take comments: Word highlights and Excel cell comments.
export function isCommentableBinaryViewer(v: unknown): boolean {
  return v === DocxView || v === XlsxView;
}

export function getViewer(path: string, opts?: { textHint?: boolean; binaryHint?: boolean }): ViewSpec {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const hit = REGISTRY[ext];
  if (hit) {
    // Sniffed-binary override for text viewers only — see TEXT_CONTENT_VIEWERS.
    if (opts?.binaryHint && TEXT_CONTENT_VIEWERS.has(hit)) return BinaryFallback;
    return hit;
  }
    // Unknown extension but the bytes sniffed as text: view and edit it as code. With no hint,
    // fall back.
  if (opts?.textHint) return CodeEditorView;
  return BinaryFallback;
}
