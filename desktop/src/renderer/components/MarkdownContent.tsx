import React, { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import type { Plugin, PluggableList } from 'unified';
import type { Root, Element, RootContent } from 'hast';
import { visitParents } from 'unist-util-visit-parents';
import { rehypeLinkTokens } from './rehype-link-tokens';
import { rehypeFileLinks } from './rehype-file-links';
import { Button } from './ui';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { FilepathToken } from './FilepathToken';
import { BareFileCode } from './BareFileCode';
import { CONVERSATIONS_FENCE, parseConversationRefs } from '../../shared/chatsearch-refs';
import ChatsearchRefBlock from './tool-views/ChatsearchRefBlock';
import { SessionRefsEnabled } from './session-refs-context';
import { ANCHOR_SKIP_ATTR } from './comments/anchor-skip';
import { remarkMathSpans } from './math/math-syntax';
import { MathFormula } from './math/MathFormula';
import {
  startStream, advanceStream, withDefinitions, splitOpenFence, fenceChunks, scanOpenList, listSplitOf, type ListScan, type StreamView,
  DETAILS_OPEN_WITH_SUMMARY, DETAILS_OPEN, DETAILS_SUMMARY, DETAILS_CLOSE, DETAILS_OPEN_ANY,
  fenceOverHighlightLimit, canDrawInSlices, sliceCuts, nextSliceEnd, PROGRESSIVE_FIRST_CHARS, PROGRESSIVE_BATCH_CHARS,
} from './markdown-blocks';
import { scanOpenTable, tableSplitOf, type TableScan } from './markdown-open-table';
import { Tooltip } from './ui';
import { copyText } from './context-menu/clipboard';
import { announceFailed } from '../utils/announce';

/**
 * Tags every <code> inside a <pre> with data-block: the parent chain is the only reliable block/inline
 * signal (a fence with no language gets no className).
 */
const rehypeMarkBlockCode: Plugin<[], Root> = () => (tree: Root) => {
  visitParents(tree, 'element', (node, ancestors) => {
    const el = node as Element;
    if (el.tagName !== 'code') return;
    const inPre = ancestors.some(
      (a) => a.type === 'element' && (a as Element).tagName === 'pre',
    );
    if (inPre) el.properties = { ...el.properties, 'data-block': 'true' };
  });
};

/**
 * Only a strict details/summary pair becomes real elements. Every other raw HTML node becomes plain text,
 * because model-written HTML stays inert (hence no rehype-raw).
 */
const rehypeSafeDisclosures: Plugin<[{ disclosures?: boolean; literal?: boolean }?], Root> =
  (options) => (tree: Root) => {
  const renderDisclosures = options?.disclosures ?? true;
  const processChildren = (parent: Root | Element) => {
    const children = parent.children;
    for (let index = 0; index < children.length; index++) {
      const child = children[index] as RootContent & { value?: string };
      if (child.type === 'element') processChildren(child as Element);
      if (child.type !== 'raw' || typeof child.value !== 'string') continue;
      if (options?.literal) {
        // Flow-level parents get a paragraph of their own; anywhere else the text stays in the line.
        const block = parent.type === 'root' || (parent as Element).tagName === 'blockquote';
        children[index] = {
          type: 'element', tagName: block ? 'p' : 'span',
          properties: { className: block ? ['mb-3', 'last:mb-0', 'leading-relaxed', 'whitespace-pre-wrap'] : ['whitespace-pre-wrap'] },
          children: [{ type: 'text', value: child.value.replace(/\n$/, '') }],
        };
        continue;
      }

      // The patterns are shared with markdown-blocks.ts, whose streaming planner must predict what this pairs.
      const combinedOpening = child.value.match(DETAILS_OPEN_WITH_SUMMARY);
      const detailsOnly = child.value.match(DETAILS_OPEN);
      let summary = combinedOpening?.[2];
      let contentStart = index + 1;
      if (!summary && detailsOnly) {
        // Skip CommonMark's whitespace text nodes while looking for a separately parsed <summary>.
        let summaryIndex = index + 1;
        while (summaryIndex < children.length
          && children[summaryIndex].type === 'text'
          && hastText(children[summaryIndex]).trim() === '') summaryIndex++;
        const summaryNode = children[summaryIndex] as RootContent & { value?: string };
        const summaryMatch = summaryNode?.type === 'raw'
          ? summaryNode.value?.match(DETAILS_SUMMARY)
          : null;
        if (summaryMatch) {
          summary = summaryMatch[1];
          contentStart = summaryIndex + 1;
        }
      }

      if (summary !== undefined && renderDisclosures) {
        const closingIndex = children.findIndex(
          (candidate, candidateIndex) => candidateIndex >= contentStart
            && candidate.type === 'raw'
            && DETAILS_CLOSE.test((candidate as RootContent & { value?: string }).value ?? ''),
        );
        // Nested raw disclosures are left unpaired rather than paired wrongly.
        const hasNestedOpening = children.slice(contentStart, closingIndex).some(
          (candidate) => candidate.type === 'raw'
            && DETAILS_OPEN_ANY.test((candidate as RootContent & { value?: string }).value ?? ''),
        );
        if (closingIndex !== -1 && !hasNestedOpening) {
          const disclosureChildren: Element['children'] = children
            .slice(contentStart, closingIndex)
            .filter((candidate) => candidate.type !== 'doctype');
          const details: Element = {
            type: 'element',
            tagName: 'details',
            properties: (combinedOpening?.[1] ?? detailsOnly?.[1]) ? { open: true } : {},
            children: [
              {
                type: 'element',
                tagName: 'summary',
                properties: {},
                children: [{ type: 'text', value: summary }],
              },
              ...disclosureChildren,
            ],
          };
          processChildren(details);
          children.splice(index, closingIndex - index + 1, details);
          continue;
        }
      }

      // Never hand raw HTML to React. The tag matcher respects a quoted `>`, so attributes cannot spill into linkified text.
      const readable = child.value.replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g, '').trim();
      children.splice(index, 1, ...(readable ? [{ type: 'text' as const, value: readable }] : []));
      if (!readable) index--;
    }
  };

  processChildren(tree);
};

/** Collect the raw text of a hast subtree (highlighting turns a code element's children into <span>s). */
/** Height in rem a skipped code block holds: 1.25rem per line plus the 1.5rem the <pre> pads. */
export function placeholderRem(lines: number): number {
  return lines * 1.25 + 1.5;
}

/** How many lines a <pre> shows for this text: a final newline does not start another line. Always at least 1. */
export function codeLineCount(text: string): number {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  let n = 1;
  for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) n++;
  return n;
}

function hastText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; value?: string; children?: unknown[] };
  if (n.type === 'text') return n.value ?? '';
  if (Array.isArray(n.children)) return n.children.map(hastText).join('');
  return '';
}

/**
 * rehype-highlight, with ONE highlighter shared by every render: react-markdown rebuilds its processor
 * per render (once per streamed word), and building a highlighter each time is slow.
 */
const sharedHighlight = (rehypeHighlight as unknown as () => (tree: Root, file: unknown) => void)();
/**
 * Fences over the highlight limit (markdown-blocks.ts) lose their language class before highlighting, so one
 * huge block cannot freeze the page. It then draws like a fence with no language.
 */
function dropLanguageFromHugeFences(tree: Root) {
  visitParents(tree, 'element', (node, ancestors) => {
    const el = node as Element;
    if (el.tagName !== 'code' || !Array.isArray(el.properties?.className)) return;
    const parent = ancestors[ancestors.length - 1] as Element | undefined;
    if (parent?.type !== 'element' || parent.tagName !== 'pre') return;
    const texts = el.children.flatMap((child) => (child.type === 'text' ? [child.value] : []));
    if (!fenceOverHighlightLimit(...texts)) return;
    const rest = (el.properties.className as string[]).filter((c) => !/^(?:lang|language)-/.test(String(c)));
    // An empty class list would print class="" - delete it so the markup equals a no-language fence's.
    if (rest.length) el.properties.className = rest;
    else delete el.properties.className;
  });
}
const rehypeHighlightShared: Plugin<[], Root> = () => (tree: Root, file: unknown) => {
  dropLanguageFromHugeFences(tree);
  sharedHighlight(tree, file);
};
/** The plugin list without colouring: for the pieces of a streaming fence already over the limit. */
const uncolouredCache = new WeakMap<PluggableList, PluggableList>();
function withoutColour(plugins: PluggableList): PluggableList {
  let u = uncolouredCache.get(plugins);
  if (!u) {
    u = plugins.filter((p) => p !== rehypeHighlightShared);
    uncolouredCache.set(plugins, u);
  }
  return u;
}

// Module-scope plugin arrays. URL links need no session; the filepath half is added per session below.
const remarkPluginsStable = [remarkGfm, remarkMathSpans];
const rehypePluginsStable: PluggableList = [
  rehypeSafeDisclosures,
  rehypeHighlightShared,
  rehypeMarkBlockCode,
  [rehypeLinkTokens, { filepaths: false }],
];
const filepathPlugins = (root?: string): PluggableList => [
  rehypeSafeDisclosures,
  rehypeHighlightShared,
  rehypeMarkBlockCode,
  [rehypeLinkTokens, { filepaths: true, root }],
  rehypeFileLinks, // links to files, only here: a click needs a session to resolve against
];
// One stable array per chat folder, or every render would parse every message again.
const filepathPluginsByRoot = new Map<string, PluggableList>();
function rehypePluginsWithFilepaths(root = ''): PluggableList {
  let plugins = filepathPluginsByRoot.get(root);
  if (!plugins) filepathPluginsByRoot.set(root, plugins = filepathPlugins(root));
  return plugins;
}
const rehypePluginsLiteral: PluggableList = [
  [rehypeSafeDisclosures, { literal: true }],
  rehypeHighlightShared,
  rehypeMarkBlockCode,
  [rehypeLinkTokens, { filepaths: false }],
];
const rehypePluginsPreview: PluggableList = [
  [rehypeSafeDisclosures, { disclosures: false }],
  rehypeHighlightShared,
  rehypeMarkBlockCode,
  [rehypeLinkTokens, { filepaths: false }],
];

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  // The timer is cleared on unmount: otherwise it sets state after tests tear down jsdom and fails the run.
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (resetTimer.current) clearTimeout(resetTimer.current); }, []);

  const handleCopy = async () => {
    // copyText, not navigator.clipboard: that does not exist in a phone browser over plain http.
    if (!(await copyText(text))) { announceFailed('copy'); return; }
    setCopied(true);
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    // The reveal classes sit on a wrapper; .touch-reveal keeps Copy visible on touch screens, which cannot hover.
    <span data-copy-reveal className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 touch-reveal">
      <Button
        // ghost, not secondary: a bordered button would draw a box on top of the code.
        variant="ghost"
        size="sm"
        onClick={handleCopy}
        data-message-find-ignore
      // Copy/Copied is chrome, not message words. focus-visible:opacity-100 keeps it visible to keyboard users.
      >
        {copied ? 'Copied!' : 'Copy'}
      </Button>
    </span>
  );
}

/**
 * A web image waits behind a Show button: loading it sends a request the model chose, without a tap.
 * Parsed with URL, not a `https://` prefix test, because browsers normalise looser spellings to the same request.
 */
function isNetworkImageSrc(src: string): boolean {
  const s = src.trim();
  if (s.startsWith('//')) return true; // protocol-relative → the page's scheme
  try {
    const proto = new URL(s).protocol;
    return proto === 'http:' || proto === 'https:' || proto === 'ftp:' || proto === 'ws:' || proto === 'wss:';
  } catch {
    return false; // no scheme → relative / app-local, no network request
  }
}

// Also draws pictures the assistant made (with data-file-path for their menu).
export function ChatImage({ src, alt, ...props }: any) {
  const [shown, setShown] = useState(false);
  const source = typeof src === 'string' ? src : '';
  if (!source || !isNetworkImageSrc(source)) {
    // data:/blob:/app-local — no network request, safe to render.
    return <img src={source} alt={alt} className="max-w-full rounded my-2" {...props} />;
  }
  if (shown) {
    return <img src={source} alt={alt} className="max-w-full rounded my-2" {...props} />;
  }
  let host = 'a website';
  try { host = new URL(source).host || host; } catch { /* keep the generic label */ }
  return (
    <Tooltip text={`Load image from ${host}`}>
      <button
        type="button"
        onClick={() => setShown(true)}
        // ANCHOR_SKIP_ATTR: this label is interaction state, so comment anchoring must not capture or search it.
        {...{ [ANCHOR_SKIP_ATTR]: true }}
        className="my-2 inline-flex items-center gap-2 rounded border border-edge bg-inset px-3 py-2 text-sm text-fg-2 hover:bg-panel"
        data-message-find-ignore
      >
        <span aria-hidden>🖼</span>
        <span>Image from {host}</span>
        <span className="text-fg-dim">· Show</span>
      </button>
    </Tooltip>
  );
}

// Module scope: a stable object stops ReactMarkdown re-reconciling the whole tree.
const mdComponents = {
  'math-tex': ({ node }: any) => (
    <MathFormula source={String(node?.properties?.dataSource ?? '')} display={node?.properties?.dataDisplay === 'true'} />
  ),
  img(props: any) {
    return <ChatImage {...props} />;
  },
  h1({ children, ...props }: any) {
    return <h1 className="text-xl font-bold mt-6 mb-3 pb-1.5 text-fg border-b border-edge" {...props}>{children}</h1>;
  },
  h2({ children, ...props }: any) {
    return <h2 className="text-lg font-bold mt-6 mb-3 pb-1 text-fg border-b border-edge" {...props}>{children}</h2>;
  },
  h3({ children, ...props }: any) {
    return <h3 className="text-base font-bold mt-5 mb-2 text-fg" {...props}>{children}</h3>;
  },
  h4({ children, ...props }: any) {
    return <h4 className="text-sm font-bold mt-4 mb-1.5 text-fg" {...props}>{children}</h4>;
  },
  p({ children, ...props }: any) {
    return <p className="mb-3 last:mb-0 leading-relaxed" {...props}>{children}</p>;
  },
  ol({ children, ...props }: any) {
    return <ol className="list-decimal pl-6 mb-3 space-y-1.5" {...props}>{children}</ol>;
  },
  ul({ children, ...props }: any) {
    return <ul className="list-disc pl-6 mb-3 space-y-1.5" {...props}>{children}</ul>;
  },
  li({ children, ...props }: any) {
    return <li className="leading-relaxed" {...props}>{children}</li>;
  },
  hr({ ...props }: any) {
    return <hr className="border-edge my-5" {...props} />;
  },
  blockquote({ children, ...props }: any) {
    return (
      <blockquote className="border-l-2 border-edge pl-3 my-3 text-fg-dim italic" {...props}>
        {children}
      </blockquote>
    );
  },
  strong({ children, ...props }: any) {
    return <strong className="font-bold text-fg" {...props}>{children}</strong>;
  },
  em({ children, ...props }: any) {
    return <em className="italic text-fg-2" {...props}>{children}</em>;
  },
  pre({ children, node, ...props }: any) {
    // Text comes from the source AST, not the rendered children — see hastText.
    const codeText = hastText(node);
    // A `conversations` fence is the assistant naming past conversations. Gated on the context so a previewed past
    // transcript does not render dead rows.
    if (isConversationsFence(node)) {
      return <ConversationsFence body={codeText} />;
    }
    return (
      // yc-code-block lets the browser skip off-screen blocks (globals.css). The wrapper draws the frame and the <pre>
      // fades, because a mask on the framed box would fade its border and fill too.
      <CodeBlockFrame codeText={codeText} line={node?.position?.start.line}>
        {/* yc-code lets globals.css out-specify highlight.js's `pre code.hljs` box. Don't drop it. */}
        <pre className="yc-code scroll-mask-x p-3 overflow-x-auto text-sm text-fg" {...props}>
          {children}
        </pre>
        {/* Copy takes a still-typing fence's frozen head plus the tail drawn here. */}
        <FenceCopyButton tailText={codeText} line={node?.position?.start.line} />
      </CodeBlockFrame>
    );
  },
  code({ className, children, node, ...props }: any) {
    const isBlock = props['data-block'] !== undefined;
    if (!isBlock) {
      return (
        <code className="text-sm text-code" {...props}>
          {children}
        </code>
      );
    }
    return (
      <code className={className} {...props}>
        <FrozenFenceHead line={node?.position?.start.line} />
        <FenceTail line={node?.position?.start.line}>{children}</FenceTail>
      </code>
    );
  },
  a({ href, children, ...props }: any) {
    const isSafeHref = href && /^(https?:|mailto:)/.test(href);
    if (!isSafeHref) {
      return <span className="text-link">{children}</span>;
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-link hover:text-link-hover underline"
        {...props}
      >
        {children}
      </a>
    );
  },
  table({ children, ...props }: any) {
    return (
      <div className="scroll-mask-x overflow-x-auto my-3">
        <table className="border-collapse border border-edge text-sm w-full" {...props}>
          {children}
        </table>
      </div>
    );
  },
  th({ children, ...props }: any) {
    return (
      <th className="border border-edge px-3 py-2 bg-panel text-left font-bold text-fg" {...props}>
        {children}
      </th>
    );
  },
  td({ children, ...props }: any) {
    return (
      <td className="border border-edge px-3 py-2" {...props}>
        {children}
      </td>
    );
  },
};

/**
 * The finished head of a still-typing code fence (splitOpenFence). A context, because react-markdown builds the
 * <code> it belongs inside.
 */
interface FrozenFence {
  /** Line (1-based) of the document react-markdown is drawing where the open fence starts: the head belongs to THAT code block only. */
  line: number;
  /** Every frozen line, for the Copy button. */
  text: string;
  /** The same lines drawn once each, as the children that come first inside <code>. */
  node: React.ReactNode;
}
const FrozenFenceContext = createContext<FrozenFence | null>(null);

/** The finished lines that come first inside a still-open fence's <code> (nothing elsewhere). */
function FrozenFenceHead({ line }: { line: number | undefined }) {
  const frozen = useContext(FrozenFenceContext);
  return <>{frozen && frozen.line === line ? frozen.node : null}</>;
}

/**
 * What react-markdown drew inside <code>. Remounted as ONE piece when a chunked fence closes: patched instead, React
 * slots thousands of new spans in one by one beside their new siblings, which takes quadratic time. The <pre> stays,
 * so its sideways scroll does too.
 */
function FenceTail({ line, children }: { line: number | undefined; children: React.ReactNode }) {
  const frozen = useContext(FrozenFenceContext);
  return <React.Fragment key={frozen && frozen.line === line ? 'tail' : 'whole'}>{children}</React.Fragment>;
}

/** Copy for a code block: any finished head plus the text react-markdown drew. Nothing when the block is empty. */
function FenceCopyButton({ tailText, line }: { tailText: string; line: number | undefined }) {
  const frozen = useContext(FrozenFenceContext);
  const text = (frozen && frozen.line === line ? frozen.text : '') + tailText;
  return text ? <CopyButton text={text} /> : null;
}

/**
 * The framed box around a code block. Its line count, frozen head included, lets the browser hold its height
 * while skipping drawing (.yc-code-block).
 */
function CodeBlockFrame({ codeText, line, children }: { codeText: string; line: number | undefined; children: React.ReactNode }) {
  const frozen = useContext(FrozenFenceContext);
  const text = (frozen && frozen.line === line ? frozen.text : '') + codeText;
  return (
    <div
      className="yc-code-block relative group my-3 rounded-md bg-canvas border border-edge overflow-hidden"
      // An inline height, not a custom property: properties inherit, so each new line would restyle every coloured span.
      style={{ containIntrinsicHeight: `auto ${placeholderRem(codeLineCount(text))}rem` }}
    >
      {children}
    </div>
  );
}

/** Does this <pre> hold a fenced block whose language is `conversations`? */
function isConversationsFence(node: any): boolean {
  const code = node?.children?.find((c: any) => c?.tagName === 'code');
  const classes = code?.properties?.className;
  const list = Array.isArray(classes) ? classes : typeof classes === 'string' ? classes.split(/\s+/) : [];
  return list.includes(`language-${CONVERSATIONS_FENCE}`);
}

function ConversationsFence({ body }: { body: string }) {
  const enabled = React.useContext(SessionRefsEnabled);
  const ids = React.useMemo(() => parseConversationRefs(body), [body]);
  // No context: show the fence's text rather than swallowing the block.
  if (!enabled) return <div className="rounded-md bg-canvas border border-edge overflow-hidden"><pre className="yc-code scroll-mask-x p-3 overflow-x-auto text-sm text-fg">{body}</pre></div>;
  // The card's async titles are not message words, so find skips them.
  return <span data-message-find-ignore className="contents"><ChatsearchRefBlock shortIds={ids} /></span>;
}
// Preview mode draws nothing interactive: a file tile is itself a <button>, so buttons or links inside are invalid.
const mdPreviewComponents = {
  ...mdComponents,
  pre({ children, node: _node, ...props }: any) {
    return (
      <div className="my-3 rounded-md bg-canvas border border-edge overflow-hidden">
        <pre className="yc-code scroll-mask-x p-3 overflow-x-auto text-sm text-fg" {...props}>
          {children}
        </pre>
      </div>
    );
  },
  a({ href: _href, children, ...props }: any) {
    return <span className="text-link underline" {...props}>{children}</span>;
  },
  // A preview tile never loads a network image (see ChatImage).
  img({ src, alt }: any) {
    const source = typeof src === 'string' ? src : '';
    if (source && !isNetworkImageSrc(source)) {
      return <img src={source} alt={alt} className="max-w-full rounded" />;
    }
    return <span className="text-fg-dim">[image]</span>;
  },
  // No focusable chip inside a tile's <button>; the path renders as text.
  'filepath-token': ({ node, ...props }: any) => {
    const p = (node as Element)?.properties ?? {};
    const raw = (p['data-raw'] as string) ?? (p['data-path'] as string) ?? props['data-raw'] ?? '';
    return <span className="text-fg-dim">{raw}</span>;
  },
};

/**
 * The finished part of a long list or table that is still being typed (splitOpenList, markdown-open-table.ts).
 * It is drawn inside the live <ul>/<ol>/<tbody> through this context, so numbering, spacing, column widths and
 * sibling selectors match a single render.
 */
interface FrozenBlock {
  kind: 'list' | 'table';
  /** Line (1-based) of the document react-markdown is drawing where the live block starts: the head belongs to THAT one only. */
  line: number;
  ordered: boolean;
  /** Set by the live block when it drew the head; if it never does, the chunk falls back to drawing it whole. */
  claimed: { current: boolean };
  /** The whole list's first number (the live tail would otherwise claim the number of ITS first item). */
  start: number;
  node: React.ReactNode;
}
const FrozenBlockContext = createContext<FrozenBlock | null>(null);

type MdComponents = NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']>;
/** Is this the top-level element that starts on `line` of the document react-markdown is drawing (not one nested inside another)? */
const isAt = (node: any, line: number) => node?.position?.start?.line === line && node?.position?.start?.column === 1;
/** react-markdown's children without the trailing newline: the live block's own children start with one. */
const withoutLastNewline = (children: React.ReactNode) => {
  const kids = React.Children.toArray(children);
  if (kids[kids.length - 1] === '\n') kids.pop();
  return <>{kids}</>;
};
function derived(cache: WeakMap<object, MdComponents>, components: MdComponents, make: () => Record<string, unknown>): MdComponents {
  let c = cache.get(components);
  if (!c) { c = { ...components, ...make() } as MdComponents; cache.set(components, c); }
  return c;
}

const liveListCache = new WeakMap<object, MdComponents>();
const chunkListCache = new WeakMap<object, MdComponents>();
const liveTableCache = new WeakMap<object, MdComponents>();
const chunkTableCache = new WeakMap<object, MdComponents>();

/** components for the live tail: its first list also draws the frozen head, then its own (newest) items. */
function liveListComponents(components: MdComponents) {
  return derived(liveListCache, components, () => {
    const make = (tag: 'ul' | 'ol') => {
      const Base: any = (components as any)[tag] ?? tag;
      return function LiveList(props: any) {
        const head = useContext(FrozenBlockContext);
        const takes = !!head && head.kind === 'list' && head.ordered === (tag === 'ol') && isAt(props.node, head.line);
        // The head must be drawn by exactly one list; MarkdownChunk checks `claimed` after drawing.
        useLayoutEffect(() => { if (takes) head!.claimed.current = true; });
        if (!takes) return <Base {...props} />;
        // start: only the real first number, and none when it is 1 (as react-markdown leaves it).
        const start = tag === 'ol' ? { start: head!.start === 1 ? undefined : head!.start } : {};
        return <Base {...props} {...start}>{head!.node}{props.children}</Base>;
      };
    };
    return { ul: make('ul'), ol: make('ol') };
  });
}
/** components for a finished chunk of a list: its list wrapper is removed, leaving the <li>s (and the newlines between them). */
function chunkListComponents(components: MdComponents) {
  return derived(chunkListCache, components, () => {
    const make = (tag: 'ul' | 'ol') => {
      const Base: any = (components as any)[tag] ?? tag;
      return function ChunkList(props: any) {
        return isAt(props.node, 1) ? withoutLastNewline(props.children) : <Base {...props} />;
      };
    };
    return { ul: make('ul'), ol: make('ol') };
  });
}
/** components for a table's live tail: its body draws the frozen rows first. */
function liveTableComponents(components: MdComponents) {
  return derived(liveTableCache, components, () => ({
    tbody: function LiveBody({ node, children, ...props }: any) {
      const head = useContext(FrozenBlockContext);
      // The body starts two lines below the header.
      const takes = head?.kind === 'table' && isAt(node, head.line + 2);
      useLayoutEffect(() => { if (takes) head!.claimed.current = true; });
      return <tbody {...props}>{takes ? head!.node : null}{children}</tbody>;
    },
  }));
}
/** components for a finished chunk of rows: only the rows are left (not the header, the body or the table). */
function chunkTableComponents(components: MdComponents) {
  return derived(chunkTableCache, components, () => {
    const Rows = ({ children }: any) => withoutLastNewline(children);
    return {
      tbody: Rows,
      table: ({ children }: any) => <>{React.Children.toArray(children).filter((c: any) => c?.type === Rows)}</>,
    };
  });
}

/** Memo: `source` is final, so a chunk is never parsed again. */
const FrozenBlockChunk = React.memo(function FrozenBlockChunk({ source, rehypePlugins, components }: {
  source: string;
  rehypePlugins: PluggableList;
  components: MdComponents;
}) {
  return (
    <ReactMarkdown remarkPlugins={remarkPluginsStable} rehypePlugins={rehypePlugins} components={components}>
      {source}
    </ReactMarkdown>
  );
});

type OpenScan = ListScan | TableScan;
/** The scan of a piece still being typed as a long table or list, carried forward from `prev` when it only grew. */
function scanOpenBlock(source: string, prev: OpenScan | null): OpenScan | null {
  if (prev && source.startsWith(prev.source)) return prev.kind === 'list' ? scanOpenList(source, prev) : scanOpenTable(source, prev);
  return scanOpenTable(source) ?? scanOpenList(source);
}

interface Props {
  content: string;
  /** When provided, file paths detected in text are rendered as FilepathToken chips. */
  sessionId?: string;
  /** Decorative rendering for tiles: no Copy buttons, no links — nothing focusable or clickable. */
  preview?: boolean;
  /** Show anything in angle brackets as text: for reading exactly what a file or prompt says. */
  literalHtml?: boolean;
  /** The content may grow while mounted: finished blocks are drawn once (markdown-blocks.ts). */
  incremental?: boolean;
  /** The model is still writing (only with `incremental`): a long open fence may be drawn in chunks. */
  live?: boolean;
  /** A big finished document: first screenful at once, then a slice per frame. */
  progressive?: boolean;
  /** Called once with true when a progressive draw has drawn everything (false while it is still going). */
  onProgressive?: (done: boolean) => void;
}

/** One piece of a streaming message. Memo: a finished block's `source` never changes. */
const MarkdownChunk = React.memo(function MarkdownChunk({ source, defs, live, fenceAt, openScan, rehypePlugins: basePlugins, components }: {
  source: string;
  /** How far a scan of this piece as a growing list or table has got (see scanOpenBlock); null = draw it whole. */
  openScan: OpenScan | null;
  /** The reply is still streaming — the only time a long open fence may be drawn in chunks. */
  live: boolean;
  /** Where an open top-level fence starts in `source` when text comes before it (see DrawnGroup.fenceAt). */
  fenceAt?: number;
  /** The message's link definitions, when this piece could use them (see withDefinitions). */
  defs: string;
  rehypePlugins: PluggableList;
  components: React.ComponentProps<typeof ReactMarkdown>['components'];
}) {
  // A long, still-typing code fence draws its finished lines once, in chunks (splitOpenFence). Not with
  // definitions in front, and only while `live`: a reply that stops mid-fence must draw as one block.
  const split = defs || !live ? null : splitOpenFence(source, fenceAt);
  // The size limit is judged on the WHOLE fence: each chunk alone is small enough to be coloured.
  const over = !!split && fenceOverHighlightLimit(split.frozen, split.tail);
  // Chunks coloured before the fence crossed the limit are redrawn plain a few per frame; all at once stalls typing.
  const crossRef = useRef<{ at: number } | null>(null);
  // Chunks that were on the page, coloured, at the last render under the limit (0 = none yet).
  const drawnUnderRef = useRef(0);
  const [converted, setConverted] = useState(0);
  if (!split) { crossRef.current = null; drawnUnderRef.current = 0; }
  else if (!over) drawnUnderRef.current = fenceChunks(split.frozen).length;
  else if (!crossRef.current) {
    // Only chunks really drawn coloured need that; a fence first seen over the limit is plain at once.
    crossRef.current = { at: drawnUnderRef.current };
  }
  const crossAt = crossRef.current?.at ?? 0;
  useEffect(() => {
    if (!split) { setConverted(0); return; }
    if (converted >= crossAt) return;
    // rAF keeps typing and scrolling alive between batches.
    const id = requestAnimationFrame(() => setConverted((c) => Math.min(crossAt, c + CONVERT_CHUNKS_PER_FRAME)));
    return () => cancelAnimationFrame(id);
  }, [!!split, converted, crossAt]);
  const plainPlugins = over ? withoutColour(basePlugins) : basePlugins;
  const rehypePlugins = plainPlugins;
  const frozenText = split?.frozen ?? '';
  const opening = split?.opening ?? '';
  const prefix = split?.prefix ?? '';
  // The fence's line in the document drawn below (1-based): how its code block is told apart from any other.
  const line = prefix.split('\n').length;
  // Memoised on the head's text, which grows only by whole chunks, so chunks below are skipped.
  const frozen = useMemo<FrozenFence | null>(() => {
    if (!frozenText) return null;
    return {
      line,
      text: frozenText,
      node: fenceChunks(frozenText).map((chunk, i) => (
        <FrozenFenceChunk key={i} source={opening + chunk}
          // Unconverted old chunks keep the same props, so React skips them.
          rehypePlugins={over && (i >= crossAt || i < converted) ? plainPlugins : basePlugins}
          components={components} />
      )),
    };
  }, [frozenText, opening, line, over, crossAt, converted, plainPlugins, basePlugins, components]);

  // A long, still-typing list or table draws its finished items in chunks. failedAt: one whose head no live
  // block claimed is drawn whole from then on. (The scan may have read a little past `source`: see its caller.)
  const [failedAt, setFailedAt] = useState(-1);
  const scan = !split && !defs && openScan?.source.startsWith(source) && openScan.at !== failedAt ? openScan : null;
  const listSplit = scan?.kind === 'list' ? listSplitOf(source, scan) : null;
  const tableSplit = scan?.kind === 'table' ? tableSplitOf(source, scan) : null;
  const blockSplit = listSplit ?? tableSplit;
  const blockChunks = blockSplit?.chunks;
  const blockKind = listSplit ? 'list' : 'table';
  const tableHead = tableSplit?.head ?? '';
  const listOrdered = listSplit?.ordered ?? false;
  const listStart = listSplit?.start ?? 1;
  // The block's line in the document drawn below (text before it, if any, comes first).
  const blockLine = blockSplit ? blockSplit.prefix.split('\n').length : 1;
  // WHY memoised on the chunk list: it is the same array until a whole new chunk freezes.
  const frozenBlock = useMemo<FrozenBlock | null>(() => {
    if (!blockChunks || !components) return null;
    const chunkSet = blockKind === 'list' ? chunkListComponents(components) : chunkTableComponents(components);
    return {
      kind: blockKind,
      claimed: { current: false },
      line: blockLine,
      ordered: listOrdered,
      start: listStart,
      node: blockChunks.map((chunk, i) => (
        <FrozenBlockChunk key={i} source={tableHead + chunk} rehypePlugins={rehypePlugins} components={chunkSet} />
      )),
    };
  }, [blockChunks, blockKind, tableHead, listOrdered, listStart, blockLine, rehypePlugins, components]);

  // Whatever precedes the block (open HTML, a misread fence) can stop the live one appearing where expected; the
  // head would silently vanish, so redraw whole before paint.
  useLayoutEffect(() => {
    if (frozenBlock && openScan && !frozenBlock.claimed.current) setFailedAt(openScan.at);
  }, [frozenBlock, openScan]);

  let drawn = split ? prefix + opening + split.tail : withDefinitions(source, defs);
  let drawnComponents = components;
  if (listSplit) {
    drawn = listSplit.prefix + listSplit.tail;
    if (components) drawnComponents = liveListComponents(components);
  } else if (tableSplit) {
    drawn = tableSplit.prefix + tableSplit.head + tableSplit.tail;
    if (components) drawnComponents = liveTableComponents(components);
  }
  const markdown = (
    <ReactMarkdown
      remarkPlugins={remarkPluginsStable}
      rehypePlugins={rehypePlugins}
      components={drawnComponents}
    >
      {drawn}
    </ReactMarkdown>
  );
  // The Provider is ALWAYS the root: changing the root type would rebuild the block (flash, scroll jump, lost selection).
  return (
    <FrozenFenceContext.Provider value={frozen}>
      <FrozenBlockContext.Provider value={frozenBlock}>{markdown}</FrozenBlockContext.Provider>
    </FrozenFenceContext.Provider>
  );
});

/** react-markdown's components with the block wrapper removed: a chunk draws only its coloured lines. */
const chunkComponentsCache = new WeakMap<object, React.ComponentProps<typeof ReactMarkdown>['components']>();
const Bare = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
function chunkComponents(components: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']>) {
  let c = chunkComponentsCache.get(components);
  if (!c) {
    c = { ...components, pre: Bare, code: Bare };
    chunkComponentsCache.set(components, c);
  }
  return c;
}

/**
 * One finished chunk of a still-typing fence, without the <pre>/<code> the live block supplies. Colouring is per
 * chunk, so a comment or string crossing a chunk edge is off until the fence closes.
 */
const FrozenFenceChunk = React.memo(function FrozenFenceChunk({ source, rehypePlugins, components }: {
  source: string;
  rehypePlugins: PluggableList;
  components: React.ComponentProps<typeof ReactMarkdown>['components'];
}) {
  return (
    <span className="yc-fence-chunk">
      <ReactMarkdown
        remarkPlugins={remarkPluginsStable}
        rehypePlugins={rehypePlugins}
        components={components ? chunkComponents(components) : undefined}
      >
        {source}
      </ReactMarkdown>
    </span>
  );
});

/** Old coloured chunks redrawn plain per animation frame after a streaming fence passes the highlight limit. */
const CONVERT_CHUNKS_PER_FRAME = 6;

/** Groups per memoised page of a progressively drawn file (see the render of MarkdownContent). */
const GROUP_PAGE = 100;
type DrawnGroupView = StreamView['groups'][number];

/**
 * One page of a progressive draw: same keyed Fragment per group as the streaming path, skipped while its group
 * objects are unchanged.
 */
const GroupPage = React.memo(function GroupPage({ groups, startsPainted, rehypePlugins, components }: {
  groups: DrawnGroupView[];
  startsPainted: boolean;
  rehypePlugins: PluggableList;
  components: React.ComponentProps<typeof ReactMarkdown>['components'];
}) {
  let painted = startsPainted;
  return (
    <>
      {groups.map((g) => {
        const newline = g.paints && painted;
        painted ||= g.paints;
        return (
          <React.Fragment key={g.key}>
            {newline ? '\n' : null}
            {g.paints && (
              <MarkdownChunk source={g.draw} defs={g.defs} live={false} openScan={null} fenceAt={g.fenceAt} rehypePlugins={rehypePlugins} components={components} />
            )}
          </React.Fragment>
        );
      })}
    </>
  );
}, (a, b) => a.startsPainted === b.startsPainted && a.rehypePlugins === b.rehypePlugins && a.components === b.components
  && a.groups.length === b.groups.length && a.groups.every((g, i) => g === b.groups[i]));

export default React.memo(function MarkdownContent({ content, sessionId, preview, literalHtml, incremental, live = false, progressive = false, onProgressive }: Props) {
  // The chat's folder: a path under it may carry spaces.
  const sessionCwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));
  // Stable plugin arrays. The filepath half needs a session to resolve a click.
  const rehypePlugins = preview
    ? rehypePluginsPreview
    : literalHtml
      ? rehypePluginsLiteral
      : sessionId
        ? rehypePluginsWithFilepaths(sessionCwd)
        : rehypePluginsStable;

  const components = useMemo(() => {
    if (preview) return mdPreviewComponents;
    if (!sessionId) return mdComponents;
    // react-markdown lowercases custom element names, so 'filepath-token' matches the tag.
    return {
      ...mdComponents,
      // A bare file name in `backticks` that this session wrote or edited is a file chip (BareFileCode explains why).
      code: (p: any) => <BareFileCode sessionId={sessionId} Base={mdComponents.code as React.ElementType} {...p} />,
      'filepath-token': ({ node, ...props }: any) => {
        const p = (node as Element)?.properties ?? {};
        const path: string = (p['data-path'] as string) ?? props['data-path'] ?? '';
        if (!path) return null;
        // Inside a code block a chip would break the monospace grid, so the underline variant keeps the path as written.
        const inCode = (p['data-in-code'] ?? props['data-in-code']) !== undefined;
        const raw = (p['data-raw'] as string) ?? props['data-raw'] ?? path;
        // The page a PDF citation asks for.
        const page = Number(p['data-page'] ?? props['data-page']) || undefined;
        if (inCode) {
          return <FilepathToken path={path} sessionId={sessionId} page={page} variant="inline" label={raw} />;
        }
        return <FilepathToken path={path} sessionId={sessionId} page={page} />;
      },
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, preview]);

  // Streaming: markdown-blocks.ts cuts a growing message into groups. State set during render, not a ref, so a
  // render React discards leaves nothing stale.
  const [streamState, setStreamState] = useState<StreamView>(() => startStream(
    // A progressive draw starts from its first slice, not the whole text (see the slices block below).
    progressive && canDrawInSlices(content) ? content.slice(0, nextSliceEnd(sliceCuts(content), 0, PROGRESSIVE_FIRST_CHARS, content.length)) : content,
  ));
  // How far each growing list's or table's scan has got, by group. A ref is safe: the scan checks the text itself.
  const openScansRef = useRef(new Map<number, OpenScan>());
  // Progressive draw (file viewer): the streaming path gets a prefix that grows one slice per frame (PROGRESSIVE_*
  // in markdown-blocks.ts). Text a prefix cannot draw faithfully is drawn whole.
  const cuts = useMemo(() => (progressive && canDrawInSlices(content) ? sliceCuts(content) : null), [progressive, content]);
  const [shown, setShown] = useState<{ content: string; end: number }>({ content: '', end: 0 });
  let shownEnd = content.length;
  if (cuts) {
    shownEnd = shown.content === content ? shown.end : nextSliceEnd(cuts, 0, PROGRESSIVE_FIRST_CHARS, content.length);
    // A new text restarts the slices (state set during render, as above).
    if (shown.content !== content) setShown({ content, end: shownEnd });
  }
  const progressiveDone = shownEnd >= content.length;
  const onProgressiveRef = useRef(onProgressive);
  onProgressiveRef.current = onProgressive;
  useEffect(() => {
    if (!progressive) return;
    onProgressiveRef.current?.(progressiveDone);
    if (!cuts || progressiveDone) return;
    // One slice per frame; a hidden window stops drawing.
    const id = requestAnimationFrame(() => {
      setShown((cur) => (cur.content === content ? { content, end: nextSliceEnd(cuts, cur.end, PROGRESSIVE_BATCH_CHARS, content.length) } : cur));
    });
    return () => cancelAnimationFrame(id);
  }, [progressive, cuts, content, progressiveDone, shownEnd]);
  const drawnText = cuts ? content.slice(0, shownEnd) : content;
  const sliced = !!cuts;

  let stream = streamState;
  if ((incremental || sliced) && stream.drawn !== drawnText) {
    stream = advanceStream(stream, drawnText);
    setStreamState(stream);
  }

  if (incremental || sliced) {
    // A keyed Fragment per group, not a wrapper, so elements are siblings as in one render and `> *` / `last:mb-0`
    // still work. '\n' only between groups that draw something. Keyed by start offset so earlier groups never rebuild.
    let painted = false;
    // A big file has thousands of groups, so finished ones go into memoised pages. Not while streaming.
    if (sliced && !incremental) {
      const pages: React.ReactNode[] = [];
      for (let at = 0; at < stream.groups.length; at += GROUP_PAGE) {
        const slice = stream.groups.slice(at, at + GROUP_PAGE);
        pages.push(<GroupPage key={slice[0].key} groups={slice} startsPainted={painted} rehypePlugins={rehypePlugins} components={components} />);
        painted ||= slice.some((g) => g.paints);
      }
      return <>{pages}</>;
    }
    // Scanned here: only the end of a live reply can be a growing list or table. `live` itself would redraw every
    // reply's last group. A group once scanned keeps its chunks when more text or the turn's end follows: drawing
    // it whole then would replace every element in it (and drop a selection).
    const lastGroup = stream.groups[stream.groups.length - 1];
    const openScanFor = (g: DrawnGroupView): OpenScan | null => {
      const held = openScansRef.current.get(g.key);
      // Already read, and every finished chunk lies inside it (a group no longer last is drawn without what followed).
      const tailAt = held?.ends.length ? held.itemStarts[held.ends[held.ends.length - 1]] : 0;
      if (held && held.source.startsWith(g.draw) && g.draw.length > tailAt) return held;
      if (!held && !(live && g === lastGroup)) return null;
      const next = g.fenceAt === undefined ? scanOpenBlock(g.draw, held ?? null) : null;
      if (next) openScansRef.current.set(g.key, next);
      else openScansRef.current.delete(g.key);
      return next;
    };
    return (
      <>
        {stream.groups.map((g) => {
          const newline = g.paints && painted;
          painted ||= g.paints;
          return (
            <React.Fragment key={g.key}>
              {newline ? '\n' : null}
              {/* A group of only link definitions draws nothing; drawing it re-parses the list per word. */}
              {g.paints && (
                <MarkdownChunk
                  source={g.draw}
                  defs={g.defs}
                  // live only for the group with an open fence, so the turn ending does not re-draw every other group.
                  live={live && g.fenceAt !== undefined}
                  openScan={openScanFor(g)}
                  fenceAt={g.fenceAt}
                  rehypePlugins={rehypePlugins}
                  components={components}
                />
              )}
            </React.Fragment>
          );
        })}
      </>
    );
  }

  return (
    <ReactMarkdown
      remarkPlugins={remarkPluginsStable}
      rehypePlugins={rehypePlugins}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
});
