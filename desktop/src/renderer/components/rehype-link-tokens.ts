import type { Plugin } from 'unified';
import type { Root, Element, Text, RootContent, Parent } from 'hast';
import { detectLinkTokens } from './markdown-linkify';

/**
 * Splits text nodes into URL links and filepath-token chips. Runs in the hast pass so "inside code?" is known, and
 * AFTER rehype-highlight so its spans are split too. Text inside <a> is skipped; code blocks are not.
 */
export const rehypeLinkTokens: Plugin<[{ filepaths: boolean; root?: string }], Root> =
  (options) => (tree: Root) => {
  const filepaths = options?.filepaths ?? false;
  const root = options?.root;

  // A hand-written walk: indexOf + splice per match is O(lines^2) on highlighted code.
  const walk = (parent: Parent, inAnchor: boolean, inPre: boolean) => {
    const children = parent.children as RootContent[];
    let out: RootContent[] | null = null;
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (node.type === 'text') {
        // Never nest <a> in <a>.
        const replacements = inAnchor ? null : splitText(node, inPre, filepaths, root);
        if (replacements) {
          if (!out) out = children.slice(0, i);
          for (const r of replacements) out.push(r);
          continue;
        }
      } else if ('children' in node && Array.isArray((node as Parent).children)) {
        const el = node.type === 'element' ? (node as Element) : null;
        walk(node as Parent, inAnchor || el?.tagName === 'a', inPre || el?.tagName === 'pre');
      }
      if (out) out.push(node);
    }
    if (out) parent.children = out as typeof parent.children;
  };
  walk(tree, false, false);
};

function splitText(textNode: Text, inPreBlock: boolean, filepaths: boolean, root?: string): RootContent[] | null {
  const matches = detectLinkTokens(textNode.value, { filepaths, root });
  if (matches.length === 0) return null;
  const replacements: RootContent[] = [];
  let cursor = 0;
  for (const m of matches) {
    if (m.start > cursor) {
      replacements.push({ type: 'text', value: textNode.value.slice(cursor, m.start) });
    }
    // Keep the matched text as the child: hastText reads it, or Copy would drop every path.
    const child: Text = { type: 'text', value: m.text };
    replacements.push(
      m.kind === 'url'
        ? ({
            type: 'element',
            tagName: 'a',
            properties: { href: m.value },
            children: [child],
          } as Element)
        : ({
            type: 'element',
            tagName: 'filepath-token',
            properties: {
              'data-path': m.value,
              'data-raw': m.text,
              // Inside a fenced block a chip would break the monospace grid.
              ...(inPreBlock ? { 'data-in-code': 'true' } : {}),
            },
            children: [child],
          } as Element),
    );
    cursor = m.end;
  }
  if (cursor < textNode.value.length) {
    replacements.push({ type: 'text', value: textNode.value.slice(cursor) });
  }
  return replacements;
}
