// Shared rig for the Word-comment tests: scratch copies of the real .docx fixtures, small in-memory documents for
// shapes the checked-in fixtures do not carry, and readers that report what Word itself would see in the saved file.
import { readFile, writeFile, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';
import type { CommentSelector } from '../../src/shared/doc-comments-types';
import { readDocxComments } from '../../src/main/doc-comments/docx-comments';

const FIXTURES_DIR = join(__dirname, '..', 'fixtures', 'doc-comments');
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const W14 = 'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
const W15 = 'xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

export const loadFixture = (name: string): Promise<Buffer> => readFile(join(FIXTURES_DIR, name));

export function textSelector(exact: string): CommentSelector {
  return { kind: 'text', selector: { type: 'TextQuoteSelector', exact, prefix: '', suffix: '', occurrence: 0 } };
}

/** Runs `fn` against a temp .docx holding `bytes` (or a copy of a named fixture); the folder is always removed. */
export async function withDocx<T>(source: string | Buffer, fn: (target: string, dir: string) => Promise<T>, name = 'doc.docx'): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-word-comments-'));
  const target = join(dir, typeof source === 'string' ? source : name);
  await writeFile(target, typeof source === 'string' ? await loadFixture(source) : source);
  try { return await fn(target, dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

/** One part of the saved file as text. */
export async function part(target: string, name: string): Promise<string> {
  return (await JSZip.loadAsync(await readFile(target))).file(name)!.async('string');
}

/** The comments the app would show for the saved file. */
export async function readSaved(target: string) {
  const r = await readDocxComments(await readFile(target), 'docs/saved.docx');
  if (!r.ok) throw new Error('saved file unreadable: ' + r.error);
  return r.comments;
}

export const quoteOf = (c: { selector: CommentSelector }): string => (c.selector.kind === 'text' ? c.selector.selector.exact : '');

/** Order-independent attribute lookup (the XML library does not keep attribute order). */
export function attr(tag: string, name: string): string | null {
  const m = new RegExp(`${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : null;
}
export const selfClosingTags = (xml: string, tag: string): string[] => xml.match(new RegExp(`<${tag}\\b[^>]*/>`, 'g')) ?? [];
export const findCommentBlock = (xml: string, rawId: string): string | null =>
  (xml.match(/<w:comment\b[^>]*>[\s\S]*?<\/w:comment>/g) ?? []).find((b) => attr(b, 'w:id') === rawId) ?? null;

/** Paragraph content in order: visible text plus where tabs/breaks/images/comment markers sit. */
export function paragraphTokens(documentXml: string): string[] {
  const out: string[] = [];
  for (const m of documentXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>|<w:(tab|br|drawing|commentRangeStart|commentRangeEnd|commentReference)\b/g)) {
    out.push(m[1] !== undefined ? `"${m[1]}"` : m[2]);
  }
  return out;
}

const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const refRun = (id: number) => `<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`;

async function packageOf(opts: { body: string; comments: string; extended?: string; extra?: { name: string; body: string } }): Promise<Buffer> {
  const zip = new JSZip();
  const ext = opts.extended ? `<Override PartName="/word/commentsExtended.xml" ContentType="${CT}.commentsExtended+xml"/>` : '';
  zip.file('[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${CT}.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="${CT}.comments+xml"/>${ext}</Types>`);
  zip.file('_rels/.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/_rels/document.xml.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${REL}/comments" Target="comments.xml"/></Relationships>`);
  zip.file('word/document.xml', opts.body);
  zip.file('word/comments.xml', opts.comments);
  if (opts.extended) zip.file('word/commentsExtended.xml', opts.extended);
  if (opts.extra) zip.file(opts.extra.name, opts.extra.body);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** A one-paragraph document whose paragraph holds exactly `inner`, with an empty comments part. */
export function docxWithParagraph(inner: string, opts: { commentsRootAttrs?: string; extra?: { name: string; body: string } } = {}): Promise<Buffer> {
  return packageOf({
    body: `${XML}<w:document ${W}><w:body><w:p>${inner}</w:p></w:body></w:document>`,
    comments: `${XML}<w:comments ${opts.commentsRootAttrs ?? `${W} ${W14}`}></w:comments>`,
    extra: opts.extra,
  });
}

/** Two comments whose ids skip (3 and 7): a count-based id minter would pick 2, the right answer is 8. */
export function docxWithGappedIds(): Promise<Buffer> {
  const note = (id: number, para: string, text: string) => `<w:comment w:id="${id}" w:author="Priya Shah" w:date="2026-09-26T09:00:00Z"><w:p w14:paraId="${para}"><w:r><w:t>${text}</w:t></w:r></w:p></w:comment>`;
  const para = (id: number, pid: string, text: string) => `<w:p w14:paraId="${pid}"><w:commentRangeStart w:id="${id}"/>${run(text)}<w:commentRangeEnd w:id="${id}"/>${refRun(id)}</w:p>`;
  return packageOf({
    body: `${XML}<w:document ${W} ${W14}><w:body>${para(3, 'E0000001', 'First commented run.')}${para(7, 'E0000002', 'Second commented run.')}<w:p w14:paraId="E0000003">${run('A brand new sentence with nothing commented yet.')}</w:p></w:body></w:document>`,
    comments: `${XML}<w:comments ${W} ${W14}>${note(3, 'F0000003', 'First note.')}${note(7, 'F0000007', 'Second note.')}</w:comments>`,
  });
}

/** A thread written by real Word: the reply (id 1) has its OWN range and reference marks beside the root's (id 0). */
export function docxWithWordMadeReply(): Promise<Buffer> {
  const c = (id: number, who: string, para: string, text: string) => `<w:comment w:id="${id}" w:author="${who}" w:date="2026-09-26T09:00:00Z"><w:p w14:paraId="${para}"><w:r><w:t>${text}</w:t></w:r></w:p></w:comment>`;
  return packageOf({
    body: `${XML}<w:document ${W} ${W14}><w:body><w:p w14:paraId="E0000001"><w:commentRangeStart w:id="0"/><w:commentRangeStart w:id="1"/>${run('Anchored text.')}<w:commentRangeEnd w:id="0"/>${refRun(0)}<w:commentRangeEnd w:id="1"/>${refRun(1)}</w:p><w:p w14:paraId="E0000002">${run('Other text.')}</w:p></w:body></w:document>`,
    comments: `${XML}<w:comments ${W} ${W14}>${c(0, 'Priya Shah', 'F0000001', 'Root.')}${c(1, 'Sam Lee', 'F0000002', 'Reply.')}</w:comments>`,
    extended: `${XML}<w15:commentsEx ${W15}><w15:commentEx w15:paraId="F0000001" w15:done="0"/><w15:commentEx w15:paraId="F0000002" w15:paraIdParent="F0000001" w15:done="0"/></w15:commentsEx>`,
  });
}
