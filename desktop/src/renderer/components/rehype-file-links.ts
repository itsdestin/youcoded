import type { Plugin } from 'unified';
import type { Root, Element, Parent, RootContent } from 'hast';

/**
 * The file a `file:` link points at, or null when it is not one this app should open. The part after `#` (`#L12`, `#L1-L2`) is dropped:
 * a file opened from the chat has no "go to line".
 * WHY only an empty or `localhost` host: `file://server/share` would make Windows reach out to that server.
 */
export function filePathOfHref(href: string): string | null {
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)(?:[?#].*)?$/i.exec(href);
  if (!match) return null;
  let path: string;
  try { path = decodeURIComponent(match[1]); } catch { return null; /* benign: a broken %xx names no file */ }
  // Checked after decoding: `%00`, and a path that decodes to `//server/share` (a network address on Windows).
  if (path.includes('\0') || /^[\\/]{2}/.test(path) || path.endsWith('/')) return null;
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

const textOf = (node: Element | RootContent): string =>
  node.type === 'text' ? node.value : 'children' in node ? (node.children as RootContent[]).map(textOf).join('') : '';

/**
 * Rehype plugin: `[calc.py](file:///work/calc.py#L12)` becomes the same file chip a plain path becomes (`filepath-token`), so it opens
 * through the same host check of what this chat may open. Antigravity links every file it mentions this way.
 * WHY here and not by allowing `file:` in the link renderer: react-markdown drops the address before our link component sees it, and
 * letting it through would make a real link the browser could follow. Every other scheme is left for that filter to block.
 * Only for chats (the caller adds it where a click has a session to resolve against).
 */
export const rehypeFileLinks: Plugin<[], Root> = () => (tree: Root) => {
  const walk = (parent: Parent) => {
    for (const node of parent.children as RootContent[]) {
      if (node.type !== 'element') continue;
      const path = node.tagName === 'a' && typeof node.properties?.href === 'string' ? filePathOfHref(node.properties.href) : null;
      if (path === null) { walk(node); continue; }
      const label = textOf(node).trim();
      const name = path.split(/[\\/]/).pop();
      // The chip shows the file's own name. Words of the writer's ("the failing test", "calc.py:12") stay as written, underlined.
      const own = label === '' || label === name || label === path;
      node.tagName = 'filepath-token';
      node.properties = { 'data-path': path, 'data-raw': own ? path : label, ...(own ? {} : { 'data-in-code': 'true' }) };
    }
  };
  walk(tree);
};
